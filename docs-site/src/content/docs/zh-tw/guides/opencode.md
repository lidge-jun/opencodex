---
title: opencode
description: 在 opencode 使用任何由 opencodex 路由的模型——執行時注入 provider 區塊，不更動你自己的 opencode 設定。
---

opencode 從合併的 JSON 設定層讀取供應商，而不是環境變數，因此沒有可注入的 `ANTHROPIC_BASE_URL` 這類插槽。`ocx opencode` 補上這個缺口：它會確保代理程式正在執行、依可見目錄組出 provider 區塊，並透過 OpenCode 的內嵌 runtime 層（`OPENCODE_CONFIG_CONTENT`）注入。

## 快速入門

```bash
ocx opencode
```

這會確保代理程式正在執行，並以產生的 `provider.opencodex` 與 `providers.opencodex` 區塊啟動該次 opencode 程序。額外引數會原樣傳遞：`ocx opencode run "hello"`。

路由模型會出現在選擇器的 `opencodex` 供應商底下：

```text
opencodex/kiro/glm-5
opencodex/gpt-5.6-sol      # native slugs stay unprefixed
```

只有在標準 `openai` 供應商已啟用且未處於 Codex Direct 模式時，不帶前綴的原生 OpenAI `gpt-*` 列才會出現；開啟 Codex Direct 模式時，可用的帳號限定 `<namespace>/gpt-*` 列仍會保留在匯出結果中。Direct 模式會轉送每個呼叫者自己的 OpenAI 憑證，而 opencode 送出的是代理的密鑰；當 `openai` 供應商被停用時，代理會拒絕所有不帶前綴的 `gpt-*` 選擇器。在這兩種狀態下，啟動器、受管理的整合與 `ocx export` 都會省略不帶前綴的 `gpt-*` 列，而不是提供一個無法執行的模型。

## 你自己的設定絕不會被修改

啟動器不會複製或改寫 `~/.config/opencode/opencode.json`、專案的 `opencode.json` / `opencode.jsonc`，或任何其他磁碟上的設定層。它可能會讀取全域或專案設定以偵測 `provider.opencodex` 或 `providers.opencodex` 覆寫，而你既有的供應商、agents、keybinds、MCP 項目，以及相對路徑的 `{file:…}` 參考，仍會從原本的檔案解析。

僅就此啟動，opencodex 會透過 OpenCode 的內嵌 runtime 層加入產生的 `provider.opencodex` 與 `providers.opencodex` 區塊。該層在全域／自訂／專案設定之後合併，且只覆寫子程序中衝突的鍵。

| 層 | 搭配 `ocx opencode` 的行為 |
| --- | --- |
| 全域／自訂／專案設定 | 磁碟上維持你寫下的原樣 |
| 內嵌 runtime（`OPENCODE_CONFIG_CONTENT`） | 接收產生的 `provider.opencodex` 與 `providers.opencodex` 兩個區塊（與繼承的內嵌設定合併） |
| 相對 `{file:…}` 路徑 | 仍相對於原本定義它們的設定檔解析 |

若全域或專案設定也定義了 `provider.opencodex` 或 `providers.opencodex`，啟動器會印出資訊提示：該次啟動由 `ocx opencode` 提供的 runtime 層會覆寫它。

## 把區塊放進你自己的設定

`ocx opencode` 只針對單次啟動注入 provider 區塊，意思是普通的 `opencode` 仍然不知道 proxy 的存在。
當你想要一般的 `opencode`——或從不經過啟動器的編輯器擴充功能——也能使用路由模型時，`ocx export`
會為你印出相同的 provider 區塊，讓你合併進自己的設定：

```bash
ocx export --client opencode
```

代理程式必須正在執行。該命令會印出設定內容、規範目的地
（`~/.config/opencode/opencode.json`，或設定 `XDG_CONFIG_HOME` 時位於其下）、合併警告，以及
env 匯出指令。它永遠不會碰那個檔案——前面一節仍然成立，把區塊放進你的設定是你自己的明確行為。

:::caution[合併，不要取代]
把 `provider.opencodex` 與 `providers.opencodex` 兩個區塊都合併進你既有的設定。用匯出的內容取代整個檔案會摧毀你的其他供應商、
agents、keybinds 與 MCP 項目。`ocx export --out` 正是為了這個原因拒絕覆寫既有檔案，所以請把
`--out` 指向暫存路徑，再把這兩個區塊複製過去：

```bash
ocx export --client opencode --out ~/opencodex-opencode.json
```
:::

與啟動器的 runtime 區塊不同，合併後的區塊是靜態快照：它不會跟著你的目錄變動。新增供應商或變更
模型可見度之後，請重新執行 `ocx export`。

合併完成後，在啟動 opencode 之前先匯出 admission key。僅綁定 loopback 的監聽器不會檢查它，但 OpenCode 會拒絕未設定的金鑰，因此在那裡任何非空值即可：

```bash
export OPENCODEX_OPENCODE_API_KEY=<your key>
```

## Admission key 不會寫入磁碟

當代理程式要求 API 金鑰時，內嵌 runtime 設定承載的是 opencode 的 `{env:…}` 參考，而不是金鑰本身。Loopback 綁定把該參考用作 `apiKey`；非 loopback 綁定則只透過 `x-opencodex-api-key` 傳送，讓代理 admission 與任何上游 `Authorization` 標頭保持分離。

Loopback 範例：

```json
"options": {
  "baseURL": "http://127.0.0.1:10100/v1",
  "apiKey": "{env:OPENCODEX_OPENCODE_API_KEY}"
}
```

非 loopback 範例：

這是遠端用戶端的手動設定範例。請先設定 TLS 前端，再使用其 HTTPS URL；OpenCodex 本身不終止 TLS，`ocx opencode` 也不會自動探索該 URL。即使在區域網路中，明文 HTTP 也會在傳輸時暴露准入憑證。另一種方式是讓代理繫結回環位址，並使用本機 SSH 通道。請參閱[資料監聽器的 TLS](/zh-tw/guides/remote-hub/#giving-the-data-listener-tls)。

```json
"options": {
  "baseURL": "https://proxy.example.com/v1",
  "headers": {
    "x-opencodex-api-key": "{env:OPENCODEX_OPENCODE_API_KEY}"
  }
}
```

真實值只會經由子程序環境傳遞。優先順序為 `OPENCODEX_API_AUTH_TOKEN`，再來是 hardened service token 檔，然後才是已設定的 API 金鑰——非 loopback 綁定需要後者。

Loopback 綁定（`127.0.0.1`，預設值）不要求資料面金鑰。但 OpenCode 本身需要非空的 `apiKey`：未設定的 `{env:…}` 參考會在送出請求前以 `Missing auth credential: apiKey` 被拒絕。當託管整合或儀表板的用戶端設定指向無驗證的 loopback 監聽器時，會把非機密的占位符 `opencodex-loopback` 寫為 `apiKey`，因此不需要匯出任何東西。包括 `ocx export` 在內的其他路徑保留該參考：在需要的地方匯出 admission key，在不檢查金鑰的 loopback 綁定上則把任意非空值匯出為 `OPENCODEX_OPENCODE_API_KEY`。只憑 loopback URL 無法確定不會檢查金鑰：綁定在 `0.0.0.0` 的公開監聽器，即使經由 `127.0.0.1` 連線，仍然要求可接受的金鑰；經由 SSH 轉發連到的已驗證監聽器也是如此。

## 還原

沒有需要還原的東西——`~/.opencodex` 下不會寫入產生的設定檔。直接執行 `opencode`，就會完全照你自己的設定讀取。

## 模型限制

只有在目錄回報具權威性的 context window 時，才會寫入 `limit.context`；若沒有，會省略整個 `limit` 區塊，opencode 沿用自己的預設值。

輸出上限使用目錄或產生的中繼資料中已知的模型上限，未知時，若供應商的 `defaultMaxOutputTokens`（最多為 context window 的一半）大於 `32000` 則使用該值，否則使用 `32000`。輸出上限始終不超過 context window；已知低於 `32000` 的上限也會保留。

`opencodex` provider 區塊每次啟動都會重新產生，因此在裡面做的 per-model 調整不會保留。請把自訂項目放在你自己的 provider 鍵底下。

## 需求

opencode 必須已安裝並位於 `PATH`：

```bash
npm install -g opencode-ai
```
