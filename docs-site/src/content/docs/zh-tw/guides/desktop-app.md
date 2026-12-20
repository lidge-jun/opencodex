---
title: 桌面應用程式
description: 在 macOS、Windows 與 Linux 上安裝及使用 OpenCodex 桌面應用程式。
---

OpenCodex 桌面應用程式結合原生系統匣與網頁儀表板。內附的 CLI 會尋找既有本機代理；只有確定沒有代理執行時，應用程式才會啟動內附的執行環境。

儀表板由找到的本機代理端點提供服務（預設連接埠 `10100`）。桌面應用程式是包裝該儀表板及內附執行環境的本機外殼。

## 安裝

### macOS

從[最新版本](https://github.com/lidge-jun/opencodex/releases)下載 `OpenCodex-<version>-macos.dmg`。開啟 DMG，將 `OpenCodex.app` 拖到 Applications。應用程式需要 macOS 13 或更新版本。

正式版 `OpenCodex.app` 使用 Developer ID 簽署並經 Apple 公證，因此第一次啟動時，macOS 通常只會要求確認開啟從網路下載的應用程式。如果 macOS 仍封鎖它，請使用 **System Settings → Privacy & Security → Open Anyway**。

#### Homebrew（桌面應用程式）

也可以透過 Homebrew Cask 安裝桌面應用程式：

```bash
brew install --cask opencodex
```

- **內建更新（`auto_updates`）**：桌面應用程式有內建更新機制，Cask 宣告了 `auto_updates true`。但指定 Cask 的 `brew upgrade --cask opencodex` 或 greedy 升級仍可能取代已透過應用程式內更新升至較新版本的應用程式。使用 Homebrew 升級前，請檢查已安裝應用程式和 Cask 的版本。
- **CLI 與背景服務**：此 Cask 只安裝包含 CLI 和 proxy 執行環境的 `OpenCodex.app`。若需要獨立 CLI 或無介面服務，可透過 npm 或版本發布封包另行安裝 `ocx`；兩者共用 `~/.opencodex` 設定。要將服務交給另行安裝的 CLI，請退出 OpenCodex，明確選擇該 CLI（若已啟用 [Desktop 的套件啟動器交接](/getting-started/installation/)，也須繞過該交接），然後執行 `ocx service install`。請參閱[終端機命令選擇](/guides/desktop-app/#using-the-ocx-cli-with-the-desktop-app)及[執行環境擁有權](/reference/cli/lifecycle/#runtime-ownership)。
- **Cask 升級後的服務**：Cask 的解除安裝步驟可能移除屬於獨立 CLI 的 `com.opencodex.proxy` launchd 工作及 plist，導致背景服務停止。升級後請退出 OpenCodex，在 macOS GUI 登入工作階段中使用上述明確選定的獨立 CLI 執行 `ocx service status`。若服務不存在，執行 `ocx service install`；若已安裝但未載入，執行 `ocx service repair`。然後再次執行 `ocx service status` 檢查。 `ocx service install` 會從 `OCX_BAKE_PORT` 或 `config.port` 讀取連接埠，而不是從已移除的工作讀取；如果服務註冊後其中任一值有所變更，請更新仍指向舊連接埠的用戶端。同一解除安裝步驟也會移除 Desktop 本身的 Start at Login 項目（launchd 工作 `OpenCodex`）；如果你有使用，請在 OpenCodex 中重新開啟 **Start at Login**。
- **使用 `--zap` 刪除資料**：`brew uninstall --zap --cask opencodex` 會刪除 `~/.opencodex` 和 `~/.opencodex-desktop`，包括這些目錄中 CLI 和 Desktop 共用的設定及狀態資料。使用 `--zap` 前，請備份要保留的資料。 2.97.0 之前的 Cask 定義沒有列出這兩個目錄，而 Homebrew 可能以安裝時記錄的定義執行解除安裝；請在 `--zap` 後檢查它們是否仍然存在，若要刪除請自行手動刪除。

### Windows

下載 `OpenCodex-<version>-windows-x64.msi` 並執行安裝程式。由於安裝程式尚未經過程式碼簽署，Windows SmartScreen 可能顯示警告；確認檔案來自版本發布頁面後，選擇 **More info → Run anyway**。

### Linux

從版本發布頁面下載 `OpenCodex-<version>-linux-x86_64.AppImage` 或 `OpenCodex-<version>-linux-amd64.deb`。

使用 AppImage：

```bash
chmod +x OpenCodex-<version>-linux-x86_64.AppImage
./OpenCodex-<version>-linux-x86_64.AppImage
```

使用 Debian 系發行版：

```bash
sudo apt install ./OpenCodex-<version>-linux-amd64.deb
```

系統匣圖示需要支援 AppIndicator 的桌面環境。

## 首次啟動

應用程式會要求內附的 CLI 執行 `ocx resolve --json`；若既有本機代理可連線，就會附著其上。只有 CLI 證實代理不存在時，才會啟動內附執行環境；結果不確定時會顯示啟動失敗。接著儀表板會在應用程式的 webview 中，以找到的 loopback 端點開啟。登入時隱藏在系統匣中啟動的應用程式會保留輕量的啟動頁，直到你第一次從系統匣開啟或再次啟動應用程式時才載入儀表板。

透過系統匣的 **Open dashboard** 或 **Open in browser**，可以在內嵌儀表板與一般瀏覽器間切換。系統匣也提供更新檢查。

在 macOS 上，關閉儀表板後，應用程式會繼續在選單列中執行。在選單列選擇 **Open Dashboard**，或從 Finder 重新開啟 OpenCodex，即可恢復儀表板，無須重新啟動代理。在同一選單中啟用 **Hide Dock icon**，便可在儀表板開啟時繼續隱藏 Dock 圖示。

## 系統匣中的用量資訊

在 macOS 與 Windows 上，點擊系統匣圖示可開啟精簡用量視窗。系統匣的 **Show usage** 也能開啟它，包括不會轉送點擊事件的 Linux 桌面環境。Linux 會在啟動時開啟儀表板，即使桌面環境不顯示系統匣圖示也一樣。

用量視窗顯示 Today 與 30 天總量、設定的用量圖表、精簡模型清單，以及 provider／帳號限制。配額重設倒數顯示在進度條旁；滑鼠停留可查看確切重設時間。既有的 **Menu bar & widget** 設定控制可見區塊與圖表。隱藏的 provider 不計入標題、總量、配額或圖表。圖表包含目前時間區間的活動。部分資料指示標記表示某些圖表資料無法可靠地歸屬。缺少的測量值不會顯示成用量為零。在 Windows 與 Linux 上，若帳號清單很長，請在用量視窗中捲動至底部，找到 Refresh 與 Dashboard。

在 macOS 上，此視窗使用原生 SwiftUI 控制項與可捲動的 AppKit 面板。macOS 26 及更新版本使用 Apple Liquid Glass；較舊系統使用原生 popover 材質。捲動長帳號清單時，標題及 Refresh、Dashboard 按鈕仍保持可見。也可以透過 **View → Show Usage** (Command-Shift-U) 開啟。按 Escape 或點擊面板外即可關閉。

系統匣選單顯示今日請求數與 token 數；啟用時也會顯示估計費用。它使用與 widget 相同的本機日期用量。選擇 **Refresh now** 可立即更新；應用程式也會每 60 秒更新一次。顯示偏好仍位於儀表板的 **Menu bar & widget** 區塊。關閉 **Today** 會隱藏摘要，關閉 **Cost** 則會移除其中的費用。

無法取得或明確未測量的用量會顯示為 `—`，而不是測得的零值。選擇只顯示圖示的標題會清除先前的計數。縮寫會保留整數中的零：一千萬 token 顯示為 `10M`，不是 `1M`。

## 更新

選擇系統匣選單中的 **Check for Updates…** 可立即檢查。正式版也會在啟動後及每六小時自動檢查。

當 Tauri updater 找到較新的應用程式版本時，macOS 選單列圖示或具備 tray host 的 Windows/Linux 系統匣圖示會顯示藍點。內嵌儀表板顯示相同的桌面更新訊號。連接同一代理的一般瀏覽器仍顯示代理套件的更新狀態。如果 shell 約三分鐘未回報，內嵌徽章會變為 unknown，直到重新連線。藍點只表示有更新；安裝仍須明確操作。

在桌面應用程式中，選擇儀表板的更新按鈕即可開啟應用程式更新頁面。你可以在其中重新檢查、安裝待處理的已簽署更新，或返回儀表板。系統匣選單也提供相同的安裝操作。如果安裝失敗，更新仍可重試。如果執行環境沒有停止，系統匣和更新頁面會顯示一項固定原因而不是原始診斷。可辨識的原因包括：Windows 拒絕停止服務（請在系統管理員權限的終端機中執行 `ocx stop`）、安全停止預算不足（請在終端機中重試 `ocx stop`）、有在服務之外啟動的服務包裝器、無法讀取服務狀態，或另一個程式佔用了執行環境的連接埠。其他失敗會顯示「the runtime did not stop」，而不是原始詳細資訊。如果有在服務之外啟動的服務包裝器，請先將其結束。然後，在具備系統匣圖示的工作階段中，請先在系統匣選單中選擇 **Stop proxy**，再重新選擇 **Install update**；直接重試可能會遇到應用程式已經重新啟動的執行環境。沒有系統匣圖示時無法使用系統匣的停止控制項，請使用下文所述的終端機更新命令，在不開啟應用程式視窗的情況下完成更新。結束代碼為 0 時，請先完成命令要求的 Windows 重新啟動，然後結束並重新開啟桌面應用程式以載入更新後的版本；結束代碼為 2 時，請依照命令回報的復原動作處理，然後用 `ocx status` 檢查正在執行的版本，復原完成後結束並重新開啟桌面應用程式。AppImage 安裝沒有 `ocx update --desktop` 路徑，只能使用應用程式本身的更新器。即使 Linux 桌面沒有系統匣圖示，也可以使用此頁面。一般瀏覽器儀表板則管理該代理的套件安裝。

安裝前，更新會使用專案簽署的 updater 公鑰驗證。在 macOS 上，應用程式內更新會下載 `OpenCodex-<version>-macos.app.tar.gz`；DMG 用於首次安裝。只有設定 updater 金鑰祕密時才會產生版本 manifest，屆時四個平台都必須完成簽署。

在 Windows 上也可以不開啟應用程式視窗進行更新，例如透過 SSH。以執行 OpenCodex 的 Windows 帳戶開啟具有系統管理員權限的終端機，執行安裝資料夾中的 `ocx.exe`：`"C:\Program Files\OpenCodex\ocx.exe" update --desktop`（若安裝在其他位置，請調整資料夾）。在 macOS 上執行 `/Applications/OpenCodex.app/Contents/MacOS/ocx update --desktop`；在 Linux Debian 套件上，以 root 身分或在允許非互動式 `sudo` 時執行 `/usr/bin/ocx update --desktop`（均須以執行 OpenCodex 的帳戶執行）。服務、以 SYSTEM 執行的排程工作或其他帳戶使用各自的 OpenCodex 主目錄，找不到這個代理，會讓它繼續執行舊版本。它會檢查與系統匣相同的已發布版本，使用相同的更新器金鑰驗證 MSI，任何不一致都會拒絕，接著以無介面方式安裝，並重新啟動仍執行舊版本的代理，讓新版本開始回應。`--check` 只回報狀態，`--json` 輸出機器可讀的結果。結束代碼 0 表示完成或已是最新；1 表示沒有安裝任何內容；2 表示更新已安裝但舊代理仍在執行（或需要先重新啟動 Windows）；3 表示結果需要檢查（安裝程式未在時限內結束、更新被中斷、`dpkg` 失敗，或無法確認已安裝的版本）。從其他安裝啟動的代理絕不會被停止。如果你手動安裝了 MSI，`ocx status` 會提示已安裝版本比執行中的代理更新，並顯示此命令。

## Widget

macOS 應用程式包含 OpenCodex WidgetKit 擴充功能。widget 設定及本機快照細節請參閱 [macOS 選單列應用程式指南](/zh-tw/guides/macos-menu-bar/)。

## 解除安裝

在 macOS 上，將 `OpenCodex.app` 從 Applications 拖到垃圾桶。在 Windows 上，從 **Installed apps** 移除 OpenCodex。在 Debian 系 Linux 上執行：

```bash
sudo apt remove opencodex
```

若使用 AppImage，請刪除下載的檔案。

若無法讀取已儲存的選單列設定，為保護檔案，系統會拒絕局部編輯。請先還原檔案，或明確重設 companion 設定後再編輯。
