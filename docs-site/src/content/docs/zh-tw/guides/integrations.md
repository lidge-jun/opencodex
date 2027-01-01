---
title: 整合
description: 從儀表板把 opencodex 連接到 OpenCode、Pi、OMP、Hermes、OpenClaw、Kimi Code、gjc、DeepSeek Harness、MiniMax Code、ZCode、Prime Agent、Aside、Raycast、omo、Cline CLI、Kilo、Command Code 與 Factory Droid——每個客戶端一個開關，每次寫入前都會先備份。
---

**路由** 分頁會把 opencodex 的 provider 區塊寫入客戶端自己的設定檔，也會把它移除。共有十八個客戶端以這種方式運作，每個都有一個開關：

在 Windows 上，要求絕對路徑的覆寫值必須包含磁碟機代號（`C:\Users\me\client`）或 UNC 共用（`\\server\share\client`）。`\Users\me\client` 和 `/client/config` 依賴目前的磁碟機，因此會被拒絕。明確支援 `~` 的選擇器仍以有效家目錄展開；Gentle Shell 不展開 `~`。

| 客戶端 | 設定檔 | 格式 | 變更生效時機 | 憑證 |
|---|---|---|---|---|
| OpenCode | `~/.config/opencode/opencode.json` | JSON | 下次直接啟動 | `OPENCODEX_OPENCODE_API_KEY` |
| Pi | `~/.pi/agent/models.json` | JSON | 新 sessions | loopback 佔位符 |
| OMP | `~/.omp/agent/models.yml` | YAML | 重新啟動 OMP 後 | `opencodex-loopback` 佔位符 |
| Hermes | `~/.hermes/config.yaml` | YAML | 新 sessions | `OPENCODEX_HERMES_API_KEY` |
| OpenClaw | `~/.openclaw/openclaw.json` | JSON5 | 立即，在執行中的 gateway 上 | `OPENCODEX_OPENCLAW_API_KEY` |
| Kimi Code | `~/.kimi-code/config.toml` | TOML | 重新啟動時，或 `/reload` | loopback 佔位符 |
| gjc | `~/.gjc/agent/models.yml` | YAML | 新 sessions，或當你開啟 `/model` 時 | non-secret loopback placeholder |
| DeepSeek Harness Desktop (`dsh`) | `$DSH_HOME/profiles/desktop/cordis.patch.yml`（預設 `~/.dsh/profiles/desktop/cordis.patch.yml`） | YAML | 熱重載 | 非秘密的 loopback bearer 佔位符 |
| DeepSeek Harness TUI (`dsh-tui`) | `$DSH_HOME/profiles/dsh-tui/cordis.patch.yml`（預設 `~/.dsh/profiles/dsh-tui/cordis.patch.yml`） | YAML | 熱重載 | 非秘密的 loopback bearer 佔位符 |
| MiniMax Code | `~/.minimax/config.yaml` | YAML | 新 sessions，或開啟模型選擇器後 | loopback 佔位符 |
| Prime Agent | `~/.prime/agent/models.json` | JSON | 新 sessions | loopback 佔位符 |
| ZCode | `~/.zcode/v2/provider_config.json` (schemaVersion 1)；舊版備援路徑：`~/.zcode/v2/config.json` | JSON | 重新啟動時 | loopback 佔位符 |
| Aside | `~/.aside/u/<account>/models.json` | JSON | 完全結束並重新開啟 Aside 後 | loopback 佔位符 |
| Raycast | `~/.config/raycast/ai/providers.yaml` | YAML | 儲存後立即生效——Raycast 會監看該檔案 | 無——僅限 loopback |
| omo | `~/.omo/agent/models.json` | JSON | 新工作階段 | loopback 佔位符 |
| Cline CLI | `~/.cline/data/settings/providers.json` + `models.json` | JSON | 結束並重新啟動後 | 僅限 loopback |
| Kilo | `~/.config/kilo` 下最先存在的 `kilo.jsonc`、`kilo.json`、`opencode.jsonc`、`opencode.json` 或 `config.json`（`XDG_CONFIG_HOME` 會移動該目錄；若都不存在則建立 `kilo.jsonc`） | JSONC | 新工作階段 | `OPENCODEX_KILO_API_KEY` |
| Command Code | `~/.commandcode/providers.json` (Windows 使用預設家目錄時：僅當 `HOME ?? USERPROFILE` 的值非空、非純空白且為 Windows 絕對路徑時使用，否則使用 `homedir()`；另行傳入的家目錄保持不變；檔案位於其下的 `.commandcode\providers.json`) | JSON | 下次啟動 Command Code 時 | 無 — 無金鑰迴環 (`apiKey: false`)；桌面應用程式需要自行登入，opencodex 絕不寫入 `auth.json` |
| Factory Droid | `~/.factory/settings.json` (`%USERPROFILE%\.factory\settings.json` Windows 上) | JSON | 檔案變更時立即生效 | 無金鑰迴環 |
| [Gemini CLI](/guides/integrations/#gemini-cli) | `~/.gemini/.env` + `settings.json` (`GEMINI_CLI_HOME`) | dotenv + JSON | 下次啟動 | 迴環佔位符，或既有的金鑰 |

具有受支援推理強度階梯的 GJC 模型會匯出 `reasoning: true`、`thinking.levels` 與 `compat.supportsReasoningEffort`，讓 GJC 提供強度選擇。原生 Codex 模型即使未在目錄中列出階梯，也會取得標準階梯。沒有已知階梯的模型會省略這些欄位；`none` 不傳送強度，`ultra` 在傳輸時會折疊成 `max`，因此不會列為選項。重新整理整合即可更新模型選項。

**DeepSeek Harness (DSH)**

受管理的整合需要 **DSH 0.1.0-rc.6** 或更新版本。Desktop 請選擇 `dsh`，TUI 請選擇 `dsh-tui`。DSH 0.1.7 及以上版本會從各自設定檔目錄的 `cordis.patch.yml` 熱重載 `[id=llm-pi-ai].config.providers.opencodex`。兩個整合可以分別啟用與重新整理。

缺少補丁時，Desktop 會檢查 `$DSH_HOME` 下的 `profiles/desktop/package.json`。TUI 會檢查該檔案、`profiles/dsh-tui/package.json` 和 Desktop 補丁。TUI 只在確認這三個檔案都不存在時使用舊版設定。請先啟動一次對應的應用程式。如果仍缺少補丁，請在對應的設定檔目錄中建立內容為 `[]` 的 `cordis.patch.yml`。

如果 Desktop 的修補檔和資訊清單都不存在，Desktop 可以使用 `$DSH_HOME/settings.yaml` 中的 `llm-pi-ai.providers.opencodex`。只有在 Desktop 和 TUI 兩個設定檔都沒有修補檔和資訊清單時，TUI 才會使用 `$DSH_HOME/settings.yaml`。停用整合後，該檔案中可能會保留空對應表 `providers: {}`。同一時間只能有一個整合管理這個共用區塊。另一個整合嘗試管理同一區塊時會回報 `conflict`。

如果補丁出現時整合仍管理著 `settings.yaml` 中的區塊，Apply 會傳回 `superseded_store`。請對擁有該區塊的整合執行 Disable，確認移除成功後再啟用對應的設定檔。如果傳回 `conflict` 或 `unsafe`，請停止操作並檢查提示中的檔案。如果 DSH 已將區塊匯入設定檔，請在接管前先檢查該項目。

手動刪除設定區塊後，儀表板可能顯示整合已關閉，但 OpenCodex 仍保留歸屬紀錄。請先完成中斷的操作。若區塊由 Desktop 管理，請執行 `ocx client off dsh`，若由 TUI 管理，請執行 `ocx client off dsh-tui`。等指令成功後再啟用另一個整合。解除歸屬紀錄或完成中斷的操作時，請使用原本的 `DSH_HOME` 路徑，包含指向目錄的連結。

Apply 與 Refresh 只修改受管理的 YAML 區塊。Apply 與 Refresh 會保留預設模型和 `deepseek-official`。Restore 會取代整個檔案。如果檔案已變更，Restore 會要求確認，並在取代前備份目前的檔案。快照之後的編輯可能會遺失。兩個整合都只支援 loopback，且不會寫入真實憑證。

MiniMax Code 依序遵循 `MINIMAX_DATA_DIR`、`MAVIS_DATA_DIR`，最後才回退到
`~/.minimax`。其受管理區塊只擁有 `custom_provider.opencodex`，不會變更
`defaultModel`、MiniMax 憑證來源或使用者的 MiniMax 登入。連接後請在 MCode
中選擇 `custom_provider:opencodex/<provider/model>`。重新整理整合也會更新有可靠來源的
逐模型 context window 與 reasoning-effort 選項；未知能力會省略，而 MCode session
目前選取的 effort 不會被覆寫。

Raycast 有兩個前提。Custom Providers 是 **Raycast Pro** 功能：免費方案下檔案仍會被寫入，但
`ocx integration client status --client raycast` 與 **路由** 頁面會回報警告，因為 Raycast 不會讀取它。
另外，Raycast 只有在你開啟一次 Raycast → Settings → AI → **Reveal Providers Config** 後才會建立
`ai` 資料夾；opencodex 以該資料夾作為安裝訊號，在它存在之前都會回報客戶端尚未安裝。Raycast 在
macOS 與 Windows 上同樣讀取 `~/.config/raycast/ai/providers.yaml`，且不遵循 `XDG_CONFIG_HOME`，
所以該路徑無法搬移。

受管理區塊是檔案 `providers` 序列中的單一元素 `id: opencodex`：`name: OpenCodex`、
`base_url: http://<host>:<port>/v1`，以及每個路由模型及其 `abilities`——`tools` 與
`system_message` 依匯出慣例設為 `true`，`vision` 依目錄的輸入模態而定，`reasoning_effort` 在模型有 effort
階梯時設定，`temperature` 對推理模型關閉。檔案中的其他 provider 會被保留，停用只移除 OpenCodex
元素。檔案一儲存 Raycast 就會套用變更，不需重新啟動；模型會在 Raycast 的模型選擇器中歸在
**OpenCodex** 群組下。Raycast 支援選填的 `api_keys`，但 OpenCodex 刻意省略該欄位，並拒絕
非 loopback 或需要准入驗證的目標，因為此整合無法提供 OpenCodex 要求的准入標頭。
macOS 私有偏好設定僅提供 Pro 狀態提示；Windows 完全不讀取該設定，狀態會是未知。
此提示不會阻擋寫入。匯出中繼資料並未證實每個模型的工具能力。其他 provider 的值會保留，
但不保證 YAML 格式與註解不變。格式說明見
[manual.raycast.com/ai/custom-providers](https://manual.raycast.com/ai/custom-providers)。

Raycast CLI 匯出與儀表板下載會使用執行中伺服器的目標位址和准入規則，包含已設定的
無驗證 loopback listener。`ocx ensure` 不會以可能與執行中伺服器不同的已儲存設定快照
重新整理 Raycast；伺服器啟動與明確執行的同步仍會更新目錄。


路徑遵循客戶端自己的環境覆寫（environment override）。對 OMP 而言，`OMP_PROFILE` 以存在與否優先於 `PI_PROFILE`，即使明確為空也一樣。具名 profile 會把 `PI_CONFIG_DIR` 當作相對於使用者家目錄的目錄名稱，並忽略 `PI_CODING_AGENT_DIR`；沒有具名 profile 時，`PI_CODING_AGENT_DIR` 勝出。OMP 支援 provider 層級的 headers，但這個最初的整合刻意只支援 loopback；遠端 `x-opencodex-api-key` 的連線設定被延後。搬移過的 `HERMES_HOME`、`KIMI_CODE_HOME` 與 `XDG_CONFIG_HOME` 路徑同樣會被遵循，而非猜測。表格列出每個客戶端的預設值。

對原生 OpenAI 模型，產生的 OMP 區塊會選用其模型層級的 Responses API，保留圖片輸入與 reasoning-effort 控制。路由模型則維持 provider 的 Chat Completions 方言，讓它們既有的 adapters 保持相容。

OpenClaw 有數個環境變數，各自負責不同的工作。`OPENCLAW_CONFIG_PATH` 選擇檔案；`OPENCLAW_STATE_DIR`、`OPENCLAW_PROFILE` 與 `OPENCLAW_HOME` 選擇狀態目錄，而偵測看的也是狀態目錄——所以 profile 或搬移過的家目錄仍會被視為已安裝，而 config 路徑覆寫只移動檔案。如果你還在用舊的 `.clawdbot` 配置，那也會被找到：現代目錄存在時勝出，只有舊目錄存在時才使用舊的。

這些必須是**絕對路徑**或以 `~` 開頭。相對路徑會被拒絕而非解析，因為它會指向各程序恰巧啟動時所在的目錄——而該路徑會與備份一起儲存，所以它明天必須指向與今天相同的檔案。

opencodex 從自己的環境讀取這些變數。如果你的 gateway 以 profile 或搬移過的家目錄執行，請以相同的變數啟動 opencodex，否則它會正確地遵循另一個安裝。

## Orca

在 Windows x64 上透過 npm 或原始碼執行 OpenCodex 時，開啟路由頁的 **Orca** 分頁或 Codex 旁的 **Orca** 卡片。完成目前的工作並完全結束 Orca，選擇代理設定，然後按下**啟動 Orca**。設定會在下次透過此按鈕啟動時生效，正在執行的工作階段維持不變。

透過這個按鈕啟動 Orca 時，OpenCodex 會使用內建的 Bun 在 `<OPENCODEX_HOME>/orca-launcher/` 建置專用程式。替換舊版本時請預留約 350 MB 可用空間。以獨立執行檔發佈的 OpenCodex 仍與 Codex 共用路由。

請在用量選單中選取本機電腦。選取遠端電腦時會顯示該電腦的用量。

- **開啟**後，Orca 內建的 Codex 聊天會透過 OpenCodex 連線。預設帳號面板會依容量加權顯示 GPT 的五小時及每週整體使用率。某個時段沒有最新統計時，保留該帳號的讀數。整體使用率沒有共同的重設時間。方案、重設額度及限制仍屬於原帳號。
- **關閉**後，即使 Codex 路由已開啟，Orca 也會直接連線至 ChatGPT，並顯示預設帳號的使用率。

此模式需要本機獨立執行的儀表板、依使用者預設安裝的 Orca 和 npm 版 Codex，以及預設的 ChatGPT 供應商。以其他方式啟動時仍會使用 Orca 選擇的 [Codex 主目錄](/zh-tw/guides/codex-integration/)。**共用 Codex 設定**表示無法使用啟動器。此功能不會修改 Orca 檔案、捷徑或全域設定。遠端主機、WSL 及自訂供應商不在支援範圍內。可在用量及記錄中查看已辨識的 Orca 請求。

## 其他五個介面不是開關

**API Keys** 管理 opencodex 自己的憑證，根本不是客戶端。**Codex CLI** 由 proxy 服務本身連接——啟動 opencodex 即套用，停止即回復原生路由——所以沒有什麼需要逐檔切換。**Claude** 保留自己的啟用旗標與 Desktop 的 Save/Apply 流程，**Grok Build** 保留其先選後套用的模型圍欄（model fence）。那些語意早於這項功能，且維持不變。**Cursor** 完全不會寫入任何內容：其分頁會顯示偵測結果、gateway 值，以及最近一次看到的請求，其餘則在 Cursor Private Inference 內部進行。

## 回復（Rollback）

每次成功的寫入都會*先*為你的檔案拍快照，所以你原本的狀態永遠可以回復：

- **Undo** 會出現在最新操作上，當你的檔案仍與我們寫入的內容相符時。
- **Restore this point…** 會出現在較舊的操作上，或當檔案在那次操作之後有變更時。跨過這樣的變更做回復會再詢問一次，才覆蓋你的較新編輯——並且也會備份它們，所以那次的回復本身也可以復原。
- 每個客戶端保留十份備份。超過之後，最舊的快照檔案會被移除，其歷史列顯示為 **Backup expired**。

停用只移除 opencodex 記錄為自己寫入的條目。如果你的檔案在我們寫入之後有變更，後續行為取決於我們自己的條目是否完好，以及檔案的格式。對於嚴格 JSON 設定檔（例如 Pi），在我們的區塊**旁邊**進行的編輯——例如新增 MCP 伺服器或你自己的 provider——會顯示為**需要更新**：重新整理會在保留你的條目的前提下合併寫入，但格式可能會被正規化。例外情況是 JSON 無法精確重寫的內容——例如 `1e999` 這類非有限數字、重寫會被四捨五入的數字（極大的整數，或小到會塌縮成零的數字）、`-0`、同一個物件裡重複出現的鍵，或巢狀層數超過 1000 層——此時開關會鎖定，確保沒有任何值被悄悄改動或刪除。**OpenCode、OpenClaw、OMP、DSH、Hermes、Kimi Code 與 Gemini CLI** 同樣不受旁邊編輯影響，但原因不同：它們的 writer 只逐位元組修補自己管理的 provider 片段，檔案其餘部分從不會被重寫。至於其餘可以包含註解的格式（gjc、MiniMax Code、Raycast——以整份文件寫出的 YAML），或當我們自己的條目被編輯過時，開關會鎖定，停用會拒絕執行，而不是猜測哪些編輯是你的。

Gemini CLI 是例外。連接期間即使變更了三項設定中的某一項，仍可關閉開關：你變更的設定會保留，只移除 opencodex 的其餘條目。請用 `gemini -m <provider>/<model>` 啟動。如果專案有自己的 `.env`，或 Gemini CLI 不信任該資料夾，則不會使用此連接。設定方式與限制請見[英文版 Gemini CLI 說明](/guides/integrations/#gemini-cli)。

Hermes 的會話標識升級是上述衝突規則的特例：既有受管設定僅新增 `session_affinity_header: session-id` 時，可透過 **Apply** 接納；其他受管欄位的修改仍會衝突。升級前，背景重新整理也會暫停此整合的模型清單更新。此設定適用於該 provider 的所有模型，需要支援此能力的 Hermes 版本，且不保證快取命中率。詳見[英文升級說明](/guides/integrations/#hermes-session-affinity)。

<a id="interrupted-changes"></a>

## 中斷的變更

如果 opencodex 在修改用戶端設定時被強制終止，或機器斷電，該變更的記錄會保留在 opencodex 設定目錄的 `integrations` 資料夾中。下一次 `ocx start`、對同一用戶端的下一次變更，或 `ocx uninstall` 會據此完成或復原該變更。你在這段期間對檔案所做的編輯會保留。

如果無法處理該變更，`ocx uninstall` 會在刪除 opencodex 設定目錄之前停止，因為這份記錄可能是用戶端檔案中某個設定區塊來自 opencodex 的唯一證據。此時服務與代理可能已經停止並移除。訊息會列出用戶端與原因，必要時也會列出記錄檔。

| 訊息中的原因 | 處理方式 |
| --- | --- |
| 用戶端目錄不存在（**is missing**） | 重新連接磁碟或還原該目錄，然後再次執行 `ocx uninstall`。如果用戶端已永久移除，請刪除訊息中指出的記錄，再重新執行。如果該目錄之後又出現，你需要自行移除其中的 opencodex 設定區塊。 |
| 由較新的版本寫入（**a newer opencodex version wrote it**） | 安裝該版本或更新的版本，並用它執行 `ocx uninstall`。不要刪除記錄：舊版本無法判斷該變更做了什麼。 |
| 目前的設定未指向該檔案（**is not a file this configuration names**） | 重新設定變更時使用的變數，例如 `CLINE_DIR` 或 `OPENCODE_CONFIG`，或將目錄設為可寫入，然後再次執行 `ocx uninstall`。 |
| `integration_mutation_busy` | 另一個程序正在修改該用戶端。等它完成後再次執行 `ocx uninstall`。 |

記錄包含用戶端設定的副本，可能含有憑證，請勿分享。損壞的記錄會以 `.corrupt` 結尾的名稱保留在原處，不會阻擋任何操作。Cline 是例外，因為它的變更涉及兩個檔案：記錄損壞，或中斷後編輯過其中一個檔案，都會使解除安裝停止。請先關閉 Cline，再依訊息指示操作。

## 預覽並確認變更

套用、取代、停用與回復現在都會先顯示預覽。對話框會明確列出哪些受管理的設定將會變更，
包括範圍有限的變更路徑，以及每項變更是新增、更新或移除值。請先檢視計畫，再進行確認。

當計畫顯示沒有變更時，表示受管理的用戶端文件已處於要求的狀態。對選取的 Aside 設定檔，
即使受管理的文件沒有變更，確認後仍可能儲存該設定檔的同步偏好。

如果檔案在你檢視後又有變更，寫入會因計畫過期而被拒絕。對話框會用更新後的計畫取代舊
計畫，並要求你再次明確確認；它絕不會自動重試寫入。如果預覽表示尚未載入模型目錄，對話框會保持開啟並
提供 **載入目錄並重試**：它會重新讀取整合清單，再重新要求計畫。

Aside 會對一次選取的單一設定檔使用相同的預覽與確認流程。**同步所有設定檔**仍是獨立的
批次操作，不會綁定到單一合併預覽。一份計畫只描述一個設定檔的檔案，
因此處於衝突狀態的 Aside 概覽卡片會提供 **選擇設定檔**，請在該設定檔頁面取代設定區塊。

## 誠實的預期

**格式通常不會被保留。** 套用會解析設定並重新寫出，所以 JSON 可能被重新格式化。OpenCode、OpenClaw、OMP、DSH、Hermes、Kimi Code 與 Gemini CLI 是例外：OpenCode、OpenClaw 與 Gemini CLI 只變更 opencodex 管理的條目，註解與鍵順序保持不變。OMP 與 Hermes 的 YAML writer 只修補 `providers.opencodex`。DSH 只修補所選設定檔補丁中的 `[id=llm-pi-ai].config.providers.opencodex` 或舊版 `settings.yaml` 中的 `llm-pi-ai.providers.opencodex`。這些 writer 逐位元組保留無關的 provider 註解與格式。如果無法安全地識別那個確切的來源範圍，操作會拒絕執行。Kimi Code 的 writer 只取代 `config.toml` 中自己的 `[providers.opencodex]` 與 `[models."opencodex/…"]` 表格，保留註解與 `[[hooks]]` 表格；若這些表格以其他方式寫入，則拒絕執行。對其他客戶端，當你需要先前的檔案位元組時請使用 Restore：快照是逐字的副本，但 GitHub Copilot Desktop App 例外：它的 Undo 只還原受管理的供應商與模型資料列；如需還原整個資料庫，請另外備份 SQLite 資料庫。

**如果某個值無法忠實重寫，開關會拒絕執行。** 往返覆蓋這些格式在實務上會用到的值種類；當它做不到時——例如使用 `inf` 或 `nan` 的 TOML 檔案，我們可用的 parser 無法準確讀回——套用會停止並說明，而不是寫入被改動的值然後宣稱成功。你會看到檔案被指名，磁碟上沒有任何東西被移動。手動編輯那個檔案仍然有效；只有我們的自動重寫會拒絕。

TOML 日期與時間值也會阻止自動重寫：合併步驟會將這些帶有型別的值轉成加引號的字串，陣列和行內表格中的值也一樣。原本就加引號的日期字串仍受支援；若要保留不加引號的日期型別，請手動編輯設定。

**Pi、Kimi Code、gjc、MiniMax Code 與受管理 DSH 整合只能對 loopback bind 運作。** 前四者的設定沒有非 loopback bind 所需的 `x-opencodex-api-key` header 欄位。DSH 雖然提供通用 headers map，但 rc.6 並未把這個專用准入 header 記錄為受支援的整合契約，因此受管理 writer 會選擇安全拒絕，而不自行猜測。請改用 SSH tunnel，或由本機 forwarder 加上該 header 後再以 loopback 存取。

**產生的 OMP 整合也刻意只支援 loopback。** OMP 確實支援 provider 層級的 headers，但這個最初的整合不會發出遠端 `x-opencodex-api-key` 憑證連線。手動的遠端 OMP 設定目前不在受管理的整合範圍內。

**Kimi Code 無法持有環境變數參考，** 所以它的設定攜帶的是 `opencodex-loopback` 佔位符而非金鑰。絕不會有任何真實憑證被寫入任何客戶端設定。

**對 `ocx opencode` 而言，launcher 的 provider 區塊勝出。** 那個 launcher 透過 `OPENCODE_CONFIG_CONTENT` 注入 `provider.opencodex`，比磁碟上相同的條目優先——你其餘的 opencode 設定仍照常套用。launcher 寫入的區塊與匯出使用相同的生效規範模型中繼資料（已知能力與推論選項），未知值不會被捏造；僅輸出上限在未知時使用 schema 必需的後備值 `min(context, max(32000, min(defaultMaxOutputTokens, floor(context / 2))))`。當你直接啟動 `opencode` 時，這裡的開關才是關鍵。

## 從終端機

相同的操作可以無頭模式使用：

```bash
ocx integration client status
ocx integration client enable --client hermes
ocx integration client disable --client hermes
ocx integration client history --client hermes
ocx integration client restore --op <opId> [--confirm-drift]
```

`--overwrite-conflict` 是 **Replace** 的終端形式：

```bash
ocx integration client enable --client zcode --overwrite-conflict
```

和 `--confirm-drift` 一樣，它永遠不會被預設：沒有這個旗標，衝突仍然會被拒絕。
它只適用於 `enable`；對衝突強制 *disable* 會刪除我們從未寫入的區塊，因此這個組合會被拒絕。

MiniMax Code 先連接一次 provider，再透過會檢查設定的 launcher 啟動：

```bash
ocx integration client enable --client mcode
ocx mcode
```

完成一次連接後，`ocx sync` 與 `POST /api/sync` 會更新 OpenCodex 已擁有的
MCode、Pi、Aside、Raycast、omo、OpenCode 與 Kilo 目錄。proxy 啟動也會更新已擁有的 Raycast 目錄。
模型可見性、provider 或 preset 變更會更新 Pi、Aside、Raycast、omo、OpenCode 與 Kilo。若區塊已刪除、
遭外部修改、不安全或由你手動移除，sync 會保持原檔不動；只有在你確定要重新
連接時才再次執行 enable。啟動新的 Pi、OpenCode 或 Kilo 工作階段，才能載入更新後的檔案。

另一個 MiniMax 平台 CLI（`mmx`）不是檔案開關整合。其文字命令使用 MiniMax 的
Anthropic 相容端點，因此 OpenCodex 提供憑證隔離、僅限 loopback 的 launcher：

```bash
ocx mmx text chat --model anthropic/claude-opus-5 --message "Hello"
ocx mmx text repl --model openai/gpt-5.6-sol
```

只有 `mmx text chat` 與 `mmx text repl` 會經過 proxy。MiniMax 原生的其他指令請直接
執行 `mmx`。wrapper 使用只含非機密 loopback 佔位符的暫存設定，不會讀取 `~/.mmx`
OAuth 或 API key，並拒絕 `--api-key`、`--base-url` 與 `--region` 覆寫。

`--confirm-drift` 永遠不會被擅自假設。如果檔案在你正要回復的操作之後有變更，指令會拒絕並告訴你，因為覆蓋你較新的編輯是你的決定。

客戶端細節是針對各專案自己的設定格式驗證過的；檢查了什麼、何時檢查，請見 `devlog/_fin/260802_client_toggle_api/002_client_toggle_matrix.md` 中的研究筆記。

## ZCode 3.14 以後

以上路徑為預設值。在預設家目錄的 `~/.zcode/v2/setting.json` 設定絕對路徑 `dataBaseDir` 後，儲存路徑改為 `<dataBaseDir>/.zcode/v2/provider_config.json`。`ZCODE_DATA_DIR` 直接指定 `.zcode` 根目錄且優先於設定；`ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 優先指定供應商檔案。設定格式錯誤、無法讀取或使用相對路徑時，新套用與更新會被拒絕。既有所有權及復原記錄會保留。參閱[路徑與復原規則的英文原文](https://opencodex.me/guides/integrations/#zcode-314-and-later)。

ZCode 3.14 把自訂供應商移到 `~/.zcode/v2/provider_config.json`，而本整合原本寫入的
`~/.zcode/v2/config.json` 只剩下一次性匯入會讀取，而那次匯入只在新檔案不存在時執行。ZCode 首次啟動
就會建立新檔案，因此只要曾經啟動過的安裝，匯入早已用掉，之後寫入 `config.json` 不會被任何東西讀到。

在可行的情況下，opencodex 現在直接寫入 `provider_config.json`。啟用整合會把 `opencodex` 供應商規則
加進該檔案，目錄重新整理會更新它，停用則精確移除 opencodex 放進去的內容。檔案中其他規則一律保持原樣，
包含其他供應商為某個同樣出現在我們這裡的模型 ID 所保留的規則。帶有 `opencodex` ID 但不是 opencodex
寫入的規則屬於衝突，而不是可以接管的東西：請在 ZCode 中處理，或使用明確的覆寫。

仍有兩種情況會拒絕而不寫入。ZCode 搬移儲存位置之前由 opencodex 寫入的區塊，會讓整合留在
`config.json`：請先在那裡停用，再重新啟用以寫入新的儲存檔。至於 `schemaVersion` 不是 opencodex
曾觀察過的 `provider_config.json`，則只會被回報而不會合併：該檔案存放 ZCode 的所有供應商，對它斷言
一種結構等於把靜默的無效果換成靜默的資料遺失。只要整合不是在寫那個檔案，狀態頁就會指出 ZCode 實際
讀取的檔案。

在第二種情況下，請在 ZCode 自己的設定中新增供應商：base URL 為 `http://127.0.0.1:10100/v1`
（請依實際繫結調整連接埠）、任意非空白金鑰，以及 `ocx export --client zcode` 列出的模型 ID。不支援
刪除 `provider_config.json` 來重新觸發 ZCode 的匯入：那會丟掉 ZCode 存放在其中的所有供應商。

## Cline CLI

Cline CLI 使用 providers.json 與 models.json。修改或同步前請結束 Cline，完成後重新啟動。復原會還原兩個原始檔案，預設供應商保持不變。此整合不會遷移舊版 VS Code 擴充功能的儲存資料。

```bash
ocx integration client enable --client cline
ocx integration client history --client cline
ocx integration client restore --op <operation-id>
```

[CLI / rollback / CLINE_PROVIDER_SETTINGS_PATH](/guides/integrations/#cline-cli).

## omo (Codex / LazyCodex) 角色推理強度

偵測到 LazyCodex 後，可在 omo 分頁的 **omo (Codex / LazyCodex)** 區段為 `$CODEX_HOME/agents/*.toml` 中的每個角色選擇模型與推理強度，再按下 **儲存**。沒有固定模型的角色所在列可以只儲存推理強度，該角色仍繼承其模型。opencodex 只會更新該角色檔案根層級的 `model` 與 `model_reasoning_effort` 鍵，缺少的固定值會插入到檔案開頭附近；角色的指令、其他註解與其他鍵維持不變。只變更模型的儲存不會傳送 `effort`，兩個檔案中的推理強度都維持原樣。選擇某個等級會插入或取代角色檔案中的 `model_reasoning_effort`；若 LazyCodex 支援該等級，也會寫入 `~/.omo/omo.jsonc` 的 `[codex].agents.<role>.reasoning`（`ultra` 只保留在角色檔案中，並移除舊的 `reasoning`）。在命令列中可用 `ocx agent roles set <role> <model> --effort <level>` 完成相同操作。

每一列都提供 **繼承推理強度**，包括已固定推理強度的角色。將已固定的強度改為此選項並儲存時，會傳送 `"effort": null`：移除角色檔案根層級的 `model_reasoning_effort` 行及其行尾註解，以及 omo.jsonc 中的 `[codex].agents.<role>.reasoning`。模型固定維持不變。之後 Codex 會像對待任何沒有自身覆寫值的角色一樣決定推理強度（明確的啟動值、`[agents]` 預設值或父工作階段），而不是使用固定的模型預設值。只能移除既有的單行字串值；多行或非字串值會以 409 `unsupported_model_value` 被拒絕，兩個檔案都不會變更。

在 `PUT /api/codex-agent-roles/{role}` 中省略 `model` 時，角色檔案中的 `model` 固定值與 omo.jsonc 中的 `model` 都維持原樣，因此沒有固定模型的角色會繼續繼承模型，只變更或清除推理強度。儀表板會為這樣的列傳送只包含推理強度的請求；若 omo.jsonc 中沒有該角色的項目，只有儲存 LazyCodex 支援的推理強度等級時，才會建立只包含 `reasoning` 的項目。儲存絕不會移除模型固定值，因此 `null` 模型會以 400 `invalid_model` 被拒絕；既沒有 `model` 也沒有 `effort` 的請求會在讀取角色檔案或 omo.jsonc 之前以 400 `empty_update` 被拒絕。`ocx agent roles set` 一律需要指定模型。

若 `~/.omo/omo.jsonc` 不存在，不會建立它。儲存時只會變更檔案文字中的這些值，因此註解、鍵的順序與格式都會保留。若檔案格式無效、要變更的鍵重複出現，或要刪除的鍵在名稱與值之間有註解，則不會變更檔案並會顯示訊息；此時請手動編輯該項目。略過鏡像不會復原角色檔案的儲存。若角色檔案已儲存但 omo.jsonc 寫入失敗，該列的按鈕會變成 **重試 omo.jsonc**，重新傳送相同的推理強度選擇，包括透過 **繼承推理強度** 進行的清除（`null`）。在重試成功之前，該角色之後任何不變更推理強度的 **儲存** 或 **自動指派** 的 **套用**，都會一併傳送這個待處理的選擇；明確選擇的推理強度會取代它。

**自動指派** 會為每個已評估、且所選模型的推理強度等級清單不為空的角色提出推理強度；**套用**、**全部套用** 或 `ocx agent roles suggest --apply` 會插入或取代該角色的 `model_reasoning_effort`。推理強度取自所選模型本身的等級：最低等級、預設等級、比預設高一級，或最高等級。等級清單為空時不會提出推理強度（`proposedEffort: null`）；此時 **套用** 會省略 `effort`，保留既有的固定強度。`null` 提案絕不會清除固定的推理強度。

## Kilo

Kilo 只會把 `provider.opencodex` 寫入 `~/.config/kilo` 下最先存在的全域檔（`XDG_CONFIG_HOME` 會移動該目錄；若沒有任何候選檔則建立 `kilo.jsonc`）。若另一個候選檔也定義 `provider.opencodex`，狀態會回報衝突且套用會拒絕。其他鍵保持不變。套用會重寫整個檔案，因此不會保留註解與尾隨逗號。每個模型的推論選擇會以變體映射的形式寫入 provider 區塊，與 OpenCode 匯出使用相同的生效規範中繼資料。`ocx sync` 與 `POST /api/sync` 會重新整理 OpenCodex 擁有的 Kilo 區塊，新的 Kilo 工作階段會載入更新後的檔案。請在 Kilo 中選擇 `opencodex/<模型>`。

即使其他候選檔發生衝突或無法剖析，停用仍可移除已記錄檔案中由 OpenCodex 管理的區塊；其他候選檔不會變動。

```bash
ocx integration client enable --client kilo
```

## Factory Droid

Factory Droid 使用 `~/.factory/settings.json`（Windows 上為 `%USERPROFILE%\.factory\settings.json`）。使用 `ocx integration client enable --client droid` 明確啟用，然後在 `/model` 中選擇自訂模型。受管理的項目不含金鑰，且僅支援迴環連線。停用會移除受管理的項目；Undo 會還原儲存的原始位元組。如果舊版 `config.json` 含有 OpenCodex 項目，或 `settings.local.json` 覆寫了 `customModels`，請先解決衝突再啟用。請參閱 [Factory BYOK 文件](https://docs.factory.ai/model-independence/byok)。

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
