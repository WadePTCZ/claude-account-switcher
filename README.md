# Claude Account Switcher

在 VS Code 裡管理多組 **Claude Code** 帳號（例如個人 Pro、公司 Team），隨時切換、監控每個帳號的 5 小時 / 7 天用量與重置時間，並且在切換帳號時**接續同一段對話**。

## 功能

| 功能 | 說明 |
|---|---|
| 多帳號管理 | 新增、匯入既有設定目錄、登入、重新命名、移除；自動辨識 Email、組織、方案（Pro / Max / Team / Enterprise） |
| 一鍵切換 | 狀態列點一下、`Ctrl+Alt+Shift+A`（mac：`Cmd+Alt+Shift+A`）或面板按鈕 |
| 切換並接續對話 | `Ctrl+Alt+Shift+C`：把目前帳號在這個專案的對話帶到另一個帳號繼續（完整接續或精簡交接），可直接在**官方 Claude Code 面板**重新開啟同一段對話 |
| 用量面板 | 每個帳號的 5 小時、7 天、模型別 7 天（Opus / Sonnet）用量條、重置倒數與時間、近 24 小時走勢、額外用量 |
| 預估用完時間 | 依近 45 分鐘的用量斜率估算「約幾分鐘後用完 5 小時額度」，或「重置前不會用完」 |
| 通知 | 用量達 80% / 95%（可自訂）通知；額度重置時通知（可切回原帳號） |
| 快用完時建議切換 | 目前帳號達門檻時，建議額度最多的帳號，按一下即切換並接續對話；也可設為自動切換 |
| 狀態列 | 目前帳號 + 5h / 7d 用量 + 倒數，達門檻變色；滑過顯示所有帳號一覽 |
| 工作區綁定 / 鎖定 | 公司專案固定用 Team 帳號、個人專案用 Pro；鎖定後切換需確認，也不會建議切到其他帳號 |
| 對話清單 | 側邊欄列出此工作區在各帳號的對話（標題、分支、執行中標記），可接續、換帳號接續、看交接摘要 |
| 狀態列橋接（選用） | 讓 Claude Code 執行時即時回報用量給面板，不需額外 API 查詢；原本的 statusLine 照常運作 |
| 本機 token 統計 | 從對話紀錄統計各帳號 5 小時 / 今日 / 7 天的 token 數（依模型分類） |
| 共用個人設定 | 新帳號可用連結共用 `~/.claude` 的 settings、CLAUDE.md、agents、commands、skills… |

## 兩種切換模式

在設定 `claudeAccounts.switchMode` 選擇：

| | 隔離模式 `isolated`（預設、建議） | 切換模式 `swap` |
|---|---|---|
| 原理 | 每個帳號一個獨立的 `CLAUDE_CONFIG_DIR`（Claude Code 官方支援的機制） | 所有帳號共用 `~/.claude`，切換時替換登入憑證與 `oauthAccount` |
| 同時使用多個帳號 | ✅ 不同終端機 / 不同 VS Code 視窗可各用各的 | ❌ 一次一個 |
| 切換範圍 | 只影響目前 VS Code 視窗的新終端機 | 整台電腦（所有 Claude Code） |
| 對話紀錄 | 各帳號分開；接續時自動複製過去 | 共用，切換後直接 `--resume` |
| 官方 Claude Code 擴充套件面板 | 透過 `claudeCode.environmentVariables` 同步，但官方擴充套件支援不完整 | ✅ 完全相容（切換後重新載入視窗） |
| 憑證存放 | 由 Claude Code 自己管理 | 非使用中的帳號憑證存在 VS Code SecretStorage（作業系統金鑰圈加密） |

> 主要在終端機使用 `claude` → 隔離模式。主要使用官方 Claude Code 擴充套件的圖形面板 → **切換模式**（偵測到官方擴充套件時，會提示你一次）。
>
> 從隔離模式改成切換模式時，擴充套件會詢問是否把各帳號目錄中的登入狀態匯入，不必重新登入。各帳號目錄裡的舊對話不會搬進 `~/.claude`。

## 安裝

到 [GitHub Releases](https://github.com/WadePTCZ/claude-account-switcher/releases) 下載 `claude-account-switcher-1.3.0.vsix`，再用下列任一方式安裝：

```bash
code --install-extension claude-account-switcher-1.3.0.vsix
```

或在 VS Code 擴充功能面板右上角「⋯ → 從 VSIX 安裝」。

需求：VS Code 1.90+、Claude Code 2.1 以上（macOS 隔離模式需要支援「依設定目錄區分 Keychain 項目」的版本，2.1.56 以上）。

## 快速開始（隔離模式）

1. 點活動列的「Claude 帳號」圖示。目前的 `~/.claude` 會自動成為第一個帳號「預設」，可重新命名為「個人 Pro」。
2. 按 **＋（新增帳號）** → 輸入名稱（例如「公司 Team」）→ 選「建立新的設定目錄」（`~/.claude-profiles/<名稱>`）→ 選擇是否共用 `~/.claude` 的個人設定。
3. 擴充套件會開一個終端機執行 `claude auth login`，在瀏覽器完成登入後會自動偵測並開始顯示用量。公司 SSO 帳號可把 `claudeAccounts.loginArgs` 改成 `auth login --sso`。
   - 瀏覽器若還登入著原本的帳號，授權會直接沿用它，結果兩個帳號其實是同一個登入；擴充套件偵測到時會警告。請先在瀏覽器登出 claude.ai（或切換帳號）再重新登入。
   - 登入沒有完成時，通知上可以「重新登入」或「移除」；用同一個名稱重新新增也會取代那筆未完成的帳號。
4. 已經用 `CLAUDE_CONFIG_DIR=~/.claude-work` 之類方式建立過帳號？用 **匯入既有的 Claude 設定目錄**。設定目錄要選目錄本身（例如 `~/.claude-work`），不能選 `.claude/projects/` 底下的對話紀錄資料夾，擴充套件會擋下這種選法。
5. 用狀態列或面板切換帳號；之後在此視窗開的終端機、以及「以目前帳號開啟 Claude 終端機」都會使用該帳號。

## 快速開始（切換模式）

主要在官方 Claude Code 擴充套件的面板裡對話時，使用這個模式。

1. 設定 `claudeAccounts.switchMode` 為 `swap`（偵測到官方 Claude Code 擴充套件時會提示你一次），依提示重新載入視窗。
2. 先把目前 `~/.claude` 登入的帳號存起來：按 **＋（新增帳號）** → 輸入名稱 → 選「儲存目前在 ~/.claude 登入的帳號」（或執行指令「儲存目前登入的帳號（切換模式）」）。
3. 新增另一個帳號：**＋（新增帳號）** → 輸入名稱 → 選「登入另一個帳號」。原本的登入會先存起來，終端機執行 `claude auth login`，完成登入後自動存成新帳號。登入沒完成時不會留下帳號，通知上可直接「重新登入」；若登入到已經儲存的帳號，會說明沒有新增的原因。
4. 之後用狀態列或面板切換：擴充套件會把目標帳號的登入憑證換進 `~/.claude`；非使用中帳號的憑證存在 VS Code SecretStorage。

## 切換帳號並接續對話

指令 **切換帳號並接續對話**（或面板上的「切換並接續對話」、對話清單上的 ⇄）：

1. 選目標帳號（額度最多的會標 ★ 建議）
2. 選要接續的對話（預設最近一段，執行中的會標記）
3. 選接續方式：

| 方式 | 做法 | 適合 |
|---|---|---|
| **完整接續** | 把對話紀錄（JSONL）連同子代理紀錄、檔案檢查點（/rewind 用）、待辦清單複製到目標帳號，再用 `claude --resume <id>` 開啟 | 需要完整上下文時。注意：新帳號沒有提示快取，第一則訊息會重送整段上下文（選單會顯示約幾 tokens） |
| **精簡交接** | 從紀錄整理出「最初任務、待辦清單、修改過的檔案、最近對話」寫成交接文件，在目標帳號開新對話並請 Claude 先讀它 | 原帳號額度快用完、對話很長時，最省用量 |

安全機制：
- 若該對話仍在原帳號的 Claude Code 中執行，會先提醒你 `/exit`（或替你關閉由本擴充套件開啟的終端機），避免兩邊同時寫入。
- 來回接續時會比對紀錄：目標較新就直接接續；兩邊各自繼續過（分岔）則詢問是否覆蓋，並先備份成 `.bak`。
- 本機 token 統計會依交接時間點，把複製過去的歷史記在實際產生它的帳號上。

### 對話屬於哪個帳號（Claude Code 2.1.339 起）

Claude Code 會在對話紀錄裡記下開始這段對話的帳號與組織，換到別的帳號接續時會先停下來：官方面板顯示「Nothing was sent: This session can't continue on your current sign-in」（選項是 Sign in 或 Continue in a copy），終端機的 `claude --resume` 則會詢問。

1.3.0 起，設定 `claudeAccounts.handoff.allowAccountSwitch`（預設開啟）會讓 Claude Code 直接用新帳號延續**同一段對話**：

- 本擴充套件以 `claude --resume` 開的終端機會設定 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`。
- 官方面板：把 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` 寫入官方擴充套件的 `claudeCode.environmentVariables`（官方擴充套件每次啟動 Claude Code 都會讀取，需開啟 `claudeAccounts.officialExtension.syncEnvironment`）。

注意：先前的對話內容會用新帳號送出，新帳號所屬組織的管理員可能看得到。不想這樣時關閉此設定，換帳號時就會由 Claude Code 詢問（登入原帳號，或另開一份副本）。對話仍會記在原帳號名下，所以之後每次在別的帳號開啟都會沿用這個設定。少數組織會限制對話保留期限，這類對話 Claude Code 仍不允許在其他帳號讀取。

## 在官方 Claude Code 面板接續（切換模式）

情境：在官方面板用公司帳號做到一半，額度到 99%，想改用個人 Pro 繼續同一段對話。

**作法 A：切換並接續（建議）**

1. 在面板分頁停留在那段對話，按 `Ctrl+Alt+Shift+C`（或狀態列 / 面板上的「切換並接續對話」），選個人 Pro。
2. 目前分頁的對話會排在第一個（標示「目前分頁」），選它。
3. 選「在官方 Claude Code 面板接續」。
4. 擴充套件會先關閉原本的公司帳號分頁（它的 Claude Code 程序跟著結束，避免兩邊同時寫入同一段紀錄），把登入換成個人 Pro，再在**同一個編輯器欄位**重新開啟同一段對話。
5. 直接在面板輸入「繼續」。

**作法 B：只切換帳號**

從狀態列切換時，如果面板有開著的對話分頁，會出現兩個選項：

- **切換並重開分頁**：關閉能辨識出對話的分頁，切換後以新帳號重新開啟同一段對話。
- **只切換**：分頁不動，你可以直接在原分頁輸入。執行中的 Claude Code 可能在下一次請求時就改用新帳號（Windows / Linux 會重新讀取憑證）；若仍顯示額度已用完，按通知上的「重開目前對話」（或指令「在目前帳號重新開啟面板中的對話」）。

補充：

- 分頁是用標題（Claude Code 的 AI 標題 / 你取的名稱）對應到對話，認不出來的分頁不會被關閉。
- 官方面板只能開啟屬於**第一個工作區資料夾**的對話；其他資料夾的對話會改在終端機接續。
- 想讓面板重開時自動帶入第一句話（例如「繼續」），設定 `claudeAccounts.handoff.panelPrompt`。依官方擴充套件版本，可能只填入輸入框，也可能直接送出。
- 對話很長時（上下文 6 萬 tokens 以上）選單會提醒：換帳號後第一則訊息會重送整段上下文，會一次用掉新帳號不少額度。可以先在原分頁 `/compact`，或改用「精簡交接」。
- 隔離模式下，面板只在目標帳號是預設 `~/.claude` 時使用；其他帳號仍在終端機接續。

## 用量資料從哪來

1. **Anthropic 用量 API**（預設開啟）：以各帳號自己的 OAuth token 呼叫 `https://api.anthropic.com/api/oauth/usage`，與 Claude Code 的 `/usage` 相同的端點，**不消耗額度**。使用中的帳號每 5 分鐘、其他帳號每 15 分鐘查一次；多個 VS Code 視窗共用快取，不會重複查詢；遇到 429 自動退避。
2. **狀態列橋接**（選用，指令「安裝狀態列橋接」）：Claude Code 本身會把 `rate_limits` 傳給 statusLine 指令；橋接腳本把這份資料存到 `<設定目錄>/.account-switcher/statusline.json` 後，再把同樣的輸入交給你原本的 statusLine 指令。完全不需 API 呼叫，Claude Code 執行時幾乎即時更新。可隨時「移除狀態列橋接」還原。
3. **本機統計**：讀取 `<設定目錄>/projects/**/*.jsonl` 的 token 使用紀錄（增量讀取、依訊息 ID 去重）。

**Token 過期**：Claude Code 的 access token 約 8 小時過期。很久沒用的帳號會顯示「Token 已過期」與最後一次的資料（重置時間已過的視窗會自動視為 0%）。按「更新 Token」可手動更新；`claudeAccounts.usage.tokenRefresh` 控制是否自動更新（預設只自動更新本擴充套件保管的憑證）。

## 工作區綁定

指令 **將此工作區綁定到帳號**：

- **預設使用**：開啟此工作區時自動切到該帳號，仍可手動切換。
- **鎖定**：切到其他帳號前要確認，也不會建議 / 自動切換到其他帳號。適合公司專案，避免用個人帳號處理公司程式碼（或反過來）。

綁定存在 VS Code 的工作區狀態中，不會寫進專案檔案。

## 指令

命令面板（`Ctrl+Shift+P`）輸入 `Claude Accounts` 可以找到：

| 指令 | 說明 |
|---|---|
| 開啟用量面板 | 在編輯器開啟所有帳號的用量面板 |
| 切換帳號 | `Ctrl+Alt+Shift+A`（mac：`Cmd+Alt+Shift+A`），也可點狀態列 |
| 切換帳號並接續對話 | `Ctrl+Alt+Shift+C`（mac：`Cmd+Alt+Shift+C`）：把目前帳號的對話帶到另一個帳號繼續 |
| 在目前帳號重新開啟面板中的對話 | 切換模式：只切換帳號後原分頁仍顯示額度用完時，用目前帳號重開同一段對話 |
| 新增帳號 | 新增帳號並登入（或儲存目前的登入） |
| 匯入既有的 Claude 設定目錄 | 隔離模式：匯入 `~/.claude-*` 或 `profilesRoot` 底下已存在的設定目錄 |
| 儲存目前登入的帳號（切換模式） | 把 `~/.claude` 目前登入的帳號存成一個帳號（只在切換模式出現） |
| 登入 / 重新登入帳號 | 對選定的帳號執行 `claude auth login` |
| 重新命名帳號 | 修改帳號的顯示名稱 |
| 移除帳號 | 從清單移除帳號；隔離模式不會刪除設定目錄，切換模式會刪除保存的憑證副本 |
| 重新整理用量 | 立即查詢用量 |
| 更新帳號 Token | 手動更新過期的 access token |
| 以目前帳號開啟 Claude 終端機 | 開一個以目前帳號執行 `claude` 的終端機 |
| 將此工作區綁定到帳號 | 此工作區預設使用或鎖定某個帳號 |
| 解除此工作區的帳號綁定 | 取消此工作區的綁定 |
| 安裝狀態列橋接（即時用量） | 讓 Claude Code 執行時即時回報用量（保留原本的 statusLine） |
| 移除狀態列橋接 | 還原原本的 statusLine 設定 |
| 讓帳號共用 ~/.claude 的個人設定 | 隔離模式：用連結讓帳號共用 `~/.claude` 的 settings、CLAUDE.md、agents 等 |
| 設定 | 開啟本擴充套件的設定 |
| 顯示紀錄 | 開啟輸出面板「Claude Accounts」 |
| 重新整理對話清單 | 重新讀取側邊欄「此工作區的對話」 |

只出現在側邊欄、狀態列或面板上的動作：

| 動作 | 說明 |
|---|---|
| 切換到指定帳號 | 狀態列提示與面板上的「切換」按鈕 |
| 對話動作… | 點一下對話時出現的動作選單 |
| 在此帳號接續 | 用這段對話所屬的帳號在終端機 `claude --resume` |
| 換到其他帳號接續… | 把這段對話帶到另一個帳號接續 |
| 檢視交接摘要 | 預覽精簡交接會產生的摘要 |
| 開啟對話紀錄（JSONL） | 開啟這段對話的 JSONL 紀錄檔 |
| 複製 Session ID | 複製這段對話的 Session ID |
| 在官方 Claude Code 面板開啟 | 在官方 Claude Code 面板開啟這段對話 |

## 設定

| 設定 | 預設 | 說明 |
|---|---|---|
| `claudeAccounts.switchMode` | `isolated` | 切換模式 |
| `claudeAccounts.profilesRoot` | `~/.claude-profiles` | 新帳號設定目錄位置 |
| `claudeAccounts.claudeCommand` | `claude` | 啟動 Claude Code 的指令或完整路徑；`claude` 不在 PATH 上時自動改用 `~/.local/bin` 或官方擴充套件內附的執行檔 |
| `claudeAccounts.loginArgs` | `auth login` | 登入參數（SSO：`auth login --sso`） |
| `claudeAccounts.workspaceAccount` | （空） | 此工作區預設使用的帳號（名稱、Email 或 ID）；一般用「將此工作區綁定到帳號」即可，不必手動設定 |
| `claudeAccounts.usage.enabled` | `true` | 查詢用量 API |
| `claudeAccounts.usage.pollIntervalSeconds` | `300` | 使用中帳號的查詢間隔 |
| `claudeAccounts.usage.inactivePollMultiplier` | `3` | 其他帳號的間隔倍數 |
| `claudeAccounts.usage.tokenRefresh` | `vaultOnly` | 過期 token 處理：`off` / `vaultOnly` / `all` |
| `claudeAccounts.notifications.thresholds` | `[80, 95]` | 用量通知門檻（也是顏色門檻） |
| `claudeAccounts.notifications.onReset` | `whenHigh` | 重置通知 |
| `claudeAccounts.autoSwitch.mode` | `suggest` | `off` / `suggest` / `auto` |
| `claudeAccounts.autoSwitch.threshold` | `95` | 觸發建議 / 自動切換的用量 |
| `claudeAccounts.handoff.defaultMode` | `ask` | 接續方式：`ask` / `resume` / `brief` |
| `claudeAccounts.handoff.openIn` | `auto` | 接續時開在哪裡：`auto`（可行時用官方面板）/ `panel` / `terminal` |
| `claudeAccounts.handoff.panelPrompt` | （空） | 在面板重開對話時預先帶入輸入框的文字，例如 `繼續` |
| `claudeAccounts.handoff.briefPrompt` | （中文預設） | 精簡交接的第一句話，`{file}` 代入交接文件路徑 |
| `claudeAccounts.handoff.allowAccountSwitch` | `true` | 換帳號後直接延續同一段對話（設定 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`），見「對話屬於哪個帳號」 |
| `claudeAccounts.officialExtension.syncEnvironment` | `true` | 同步官方擴充套件的 `claudeCode.environmentVariables`：隔離模式的 `CLAUDE_CONFIG_DIR`，以及 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG` |
| `claudeAccounts.officialExtension.settingsTarget` | `user` | 同步寫入使用者或工作區設定 |
| `claudeAccounts.sharedConfig.items` | settings.json、CLAUDE.md… | 共用設定時連結的項目 |
| `claudeAccounts.statusBar.windows` | `both` | 狀態列顯示 5h / 7d |
| `claudeAccounts.localStats.enabled` | `true` | 本機 token 統計 |

## 安全與隱私

- Token 只用來呼叫 Anthropic 自己的端點（用量、帳號資料、token 更新），不會送到其他地方，也不會寫進紀錄或面板。
- 隔離模式下不搬動任何憑證，登入與 token 更新都由 Claude Code 自己處理（除非你按「更新 Token」或把 `tokenRefresh` 設為 `all`）。
- 切換模式下，非使用中帳號的憑證存在 VS Code SecretStorage（macOS Keychain / Windows 認證管理員 / libsecret 加密）。
- 本擴充套件不會刪除任何設定目錄；「移除帳號」只是從清單移除。
- 換帳號接續同一段對話時，先前的對話內容會用新帳號送出，新帳號所屬組織的管理員可能看得到。不想這樣時，關閉 `claudeAccounts.handoff.allowAccountSwitch`。

## 疑難排解

- **終端機顯示「'claude' 不是內部或外部命令」**：Claude Code CLI 不在 PATH 上（例如原生安裝的 `%USERPROFILE%\.local\bin` 沒有加進 PATH）。1.2.1 起會自動改用 `~/.local/bin` 或官方 Claude Code 擴充套件內附的 claude；仍找不到時，把設定 `claudeAccounts.claudeCommand` 改成 claude 執行檔的完整路徑。
- **登入時瀏覽器沒有自動開啟**：切到終端機分頁「Claude 登入 · <帳號名稱>」，Claude Code 會在那裡顯示登入網址；按住 Ctrl 點網址（或複製到瀏覽器）完成登入。頁面若顯示一段代碼，貼回終端機。
- **新增的帳號其實是同一個登入**：執行 `claude auth login` 時瀏覽器若還登入著原本的 claude.ai 帳號，授權會直接沿用它。先在瀏覽器登出 claude.ai（或用無痕視窗開登入網址）再重新登入。擴充套件偵測到兩個帳號是同一個登入時會跳出警告。
- **選設定目錄時被擋下**：`.claude/projects/` 底下是 Claude Code 存放對話紀錄的資料夾，不能當作帳號的設定目錄；請選目錄本身（例如 `~/.claude-work`）。
- **換帳號後面板顯示「This session can't continue on your current sign-in」**：確認 `claudeAccounts.handoff.allowAccountSwitch` 與 `claudeAccounts.officialExtension.syncEnvironment` 都開著，且使用者（或工作區，依 `officialExtension.settingsTarget`）設定的 `claudeCode.environmentVariables` 裡有 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`。在寫入之前就開著的分頁，執行中的 Claude Code 沒有這個變數：用「在目前帳號重新開啟面板中的對話」重開分頁，或重新載入視窗。仍不行時，改用「在終端機接續」。
- **想看詳細紀錄**：執行指令「顯示紀錄」，或開啟輸出面板的「Claude Accounts」。

## 已知限制

- 用量 API 與 statusLine 的 `rate_limits` 都不是 Anthropic 正式文件化的介面，未來可能改變；擴充套件遇到格式改變時會盡量容錯並顯示「無資料」。
- 官方 Claude Code 擴充套件對 `CLAUDE_CONFIG_DIR` 的支援不完整（登入提示、對話清單仍可能讀 `~/.claude`）。若主要用官方面板，請改用切換模式。
- 在官方面板開啟指定對話用的是官方擴充套件的 `claude-vscode.editor.open` 指令（沒有時改用官方文件中的 `vscode://anthropic.claude-code/open?session=` 連結）。這不是正式公開的 API，官方改版後可能失效；失效時會改在終端機接續。
- 切換模式下，執行中的 Claude Code 何時改用新帳號取決於 Claude Code 本身（可能立即、也可能要重開分頁），擴充套件會提供「重開分頁」作為保證生效的方式。
- 若你在 shell 設定檔裡全域 `export CLAUDE_CONFIG_DIR`，「預設」帳號會被它覆蓋。
- 請遵守各帳號所屬方案與組織的使用規範（例如公司帳號只用於公司工作）。

## 開發

需求：Node.js 22 以上（`@vscode/vsce` 4 的需求）。

```bash
npm ci                 # 依 package-lock.json 安裝開發相依套件
npm run compile        # 編譯 TypeScript 到 out/
node --test out/test/core.test.js out/test/sessions.test.js   # 單元測試
npm run package        # 產生 claude-account-switcher-<版本>.vsix
```

- `npm test` 會一併執行 `test-integration/` 的整合測試。整合測試用 `HOME` 偽造家目錄，只適用 macOS / Linux；Windows 的 `os.homedir()` 讀的是 `USERPROFILE`，在 Windows 執行會讀寫真正的 `~/.claude`，請只跑上面的單元測試。
- 單元測試中 `normalizeDir('/tmp/x/')` 一項假設 POSIX 路徑，在 Windows 上會失敗。

原始碼結構：`src/core/`（不依賴 VS Code 的邏輯：憑證、用量 API、對話紀錄、交接、統計、狀態列橋接）、`src/ext/`（VS Code 整合：帳號清單、監控、切換、流程）、`src/ext/ui/`（狀態列、對話樹、面板）、`media/`（面板前端）。

## 版本紀錄

各版本的變更見 [CHANGELOG.md](https://github.com/WadePTCZ/claude-account-switcher/blob/main/CHANGELOG.md)；各版本的安裝檔在 [GitHub Releases](https://github.com/WadePTCZ/claude-account-switcher/releases)。

## 授權

[MIT](https://github.com/WadePTCZ/claude-account-switcher/blob/main/LICENSE)
