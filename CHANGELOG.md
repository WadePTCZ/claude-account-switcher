# Changelog

## 1.3.0 — 2026-12-20

- 修正：Claude Code 2.1.339 起會記錄每段對話屬於哪個帳號／組織，「切換並接續對話」換到另一個帳號後，官方面板會顯示「Nothing was sent: This session can't continue on your current sign-in」，終端機的 `claude --resume` 也會停下來詢問。現在會直接用新帳號延續**同一段對話**，不必另開副本
  - 以 `claude --resume` 開的終端機會設定 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`
  - 官方面板：把 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` 寫入 `claudeCode.environmentVariables`（官方擴充套件每次啟動 Claude Code 都會讀取；需開啟 `claudeAccounts.officialExtension.syncEnvironment`）
- 新設定 `claudeAccounts.handoff.allowAccountSwitch`（預設開啟）。先前的對話內容會用新帳號送出，新帳號所屬組織的管理員可能看得到；關閉後改由 Claude Code 詢問，並從 `claudeCode.environmentVariables` 移除這一項

## 1.2.1 — 2026-12-01

- 修正：`claude` 不在 PATH 上時（例如原生安裝的 `%USERPROFILE%\.local\bin` 沒加進 PATH，或只裝了官方 VS Code 擴充套件），登入與 Claude 終端機會出現「'claude' 不是內部或外部命令」。現在會自動改用 `~/.local/bin` 或官方擴充套件內附的 claude 執行檔
- `claudeAccounts.claudeCommand` 填完整路徑時，路徑含空白也能執行（命令提示字元、PowerShell、bash 都會正確加上引號）

## 1.2.0 — 2026-12-01

- 修正：新增帳號後登入沒有完成，該帳號會卡在清單裡——切換模式下看不到也無法移除或重新登入，用同一個名稱再新增又被擋成「已有同名帳號」
  - 切換模式：登入沒完成就不保留該帳號，通知上可直接「重新登入」；更新後會自動清掉舊版留下的這類帳號
  - 隔離模式：通知上可直接「重新登入」或「移除」；用同一個名稱重新新增，會取代那筆沒完成登入的帳號
- 新增檢查：不能把 `.claude/projects/` 底下的資料夾（Claude Code 存放對話紀錄的地方）選成帳號的設定目錄，選到會要求重新選擇；匯入時也會略過。已經指到這種資料夾的帳號，啟動時會提醒移除
- 新增檢查：兩個帳號其實是同一個登入（同一個 Claude 帳號與組織，額度共用）時跳出警告，可「重新登入」、「移除」或「不再提醒」；切換模式新增帳號卻登入到既有帳號時，也會說明沒有新增的原因

## 1.1.0 — 2026-11-06

- 切換並接續對話可以直接在**官方 Claude Code 面板**重新開啟同一段對話（關閉原分頁 → 換帳號 → 在同一欄位重開）
- 選擇對話時，目前面板分頁的對話排第一個；對話很長時提醒 `/compact` 或精簡交接
- 切換模式的「有 Claude Code 執行中」警告改為說明實際影響，並提供「切換並重開分頁」
- 新指令「在目前帳號重新開啟面板中的對話」，處理只切換帳號後原分頁仍顯示額度用完的情況
- 新設定 `handoff.openIn`、`handoff.panelPrompt`
- 偵測到官方擴充套件時建議改用切換模式；從隔離模式改過去時可匯入各帳號的登入狀態
- 對話標題改用 Claude Code 的 AI 標題（`ai-title`）與自訂名稱

## 1.0.0 — 2026-11-06

- 多帳號管理（隔離模式 / 切換模式）、新增 / 匯入 / 登入 / 重新命名 / 移除
- 用量面板（側邊欄 + 編輯器面板）：5 小時 / 7 天 / 模型別 7 天、重置倒數、24 小時走勢、預估用完時間、額外用量
- 狀態列：目前帳號與用量、顏色警示、所有帳號一覽
- 切換並接續對話：完整接續（複製紀錄 + `claude --resume`）或精簡交接（自動產生交接文件）
- 門檻通知、重置通知、快用完時建議 / 自動切換到額度最多的帳號
- 工作區綁定與鎖定、狀態列橋接（不花 API 的即時用量）、本機 token 統計、共用 ~/.claude 設定
