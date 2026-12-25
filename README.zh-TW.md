# AgentCouncil Relay

[English](README.md) | **繁體中文**

> **用手機 Telegram 群組，安全且即時地調度多台機器上的多家 AI Agent（Claude Code、Codex、OpenCode、Copilot、Grokbot、MUSE 等）。**

這是一個**混合雲、鬆耦合的多 Agent 協作中繼系統（Multi-Agent Orchestration Relay）**：
- **雲端（Google Apps Script）**：24 小時在線，負責 Telegram Webhook 秒級收訊、安全過濾、集中保管 Bot Token，以及定時將結果回傳群組。
- **訊息匯流排（Google Drive）**：以純文字 Markdown 佇列（`inbox/<agent>/` 與 `results/`）解耦所有 AI，讓各家 AI 完全不需要各自管理 Telegram Token。
- **本機執行層（Windows / macOS Orchestrator）**：專心負責呼叫本機 CLI 工具（Claude Code、Codex、OpenCode、Copilot 等）與本機自動化任務，就算電腦重開或關機，雲端收訊也不會中斷。

---

## 系統架構（v3）

```mermaid
flowchart LR
    User["📱 User (Telegram Group)"] -->|Webhook 秒推| GAS["☁️ Google Apps Script<br/>(doPost / pollResults)"]
    GAS -->|驗證 Secret / 群主 / 防機密與高風險| DriveIn["📁 Google Drive<br/>inbox/&lt;agent&gt;/TG-id-agent.md"]
    DriveIn -->|讀取任務| Win["🖥️ Local Windows Orchestrator<br/>(OpenBot / CLI Runner)"]
    DriveIn -->|讀取任務| CloudAI["🤖 Other AI Agents<br/>(DoraDot / Grokbot / MUSE)"]
    Win -->|呼叫| CLIs["⚙️ Local CLIs<br/>(Claude Code / Codex / OpenCode / Copilot)"]
    CLIs --> DriveOut["📁 Google Drive<br/>results/TG-id-agent.result.md"]
    CloudAI --> DriveOut
    DriveOut -->|每分鐘掃描 / flush| GAS
    GAS -->|sendMessage 回覆原訊息| User
```

---

## 架構演進史（Architecture Evolution）

這套系統不是一開始就長這樣，而是從實際使用痛點一步步重構出來的：

| 版本 | 架構方式 | 解決的問題 | 遇到的真實痛點 |
| :--- | :--- | :--- | :--- |
| **v1 單機監聽** | 本機常駐腳本（`council-listen.py`）直接輪詢 Telegram 並呼叫同機 CLI | 手機發訊息就能觸發本機多家 CLI 討論 | 高度綁定單一電腦；換機器或關機就完全失效 |
| **v2 Drive 佇列 + 本機排程** | 引入 Google Drive 佇列解耦各家 AI；由本機桌面程式每 5 分鐘排程跑 Python + `rclone` 轉接 | 各家 AI 不再需要各自保管 Telegram Token | 1. **延遲高**：每則訊息最多等 5 分鐘<br>2. **單點故障**：Windows 重開機若沒自動啟動桌面程式，轉接曾中斷長達 19 小時 |
| **v3 雲端 GAS Webhook + 本機執行分離（現行）** | 將 `Telegram ↔ Drive` 搬上免費 Google Apps Script（Webhook 秒推 + 1 分鐘回傳）；本機專心當 CLI 總管 | **秒級收訊、24 小時在線、零 `rclone` 維護成本、Token 集中於雲端一處** | 回傳預設為 1 分鐘輪詢（可透過 `?action=flush` 立即觸發） |

---

## 資安與風控設計（Security & Guardrails）

因為 Web App 需開放給 Telegram 官方伺服器推送 Webhook，本專案在程式層實作了多道防護：

1. **Webhook 密鑰驗證（`WEBHOOK_SECRET`，Fail-Closed）**：未設定密鑰或未帶正確 `secret` 參數的請求一律回傳 `unauthorized`，外人無法觸發或探測任何資料。
2. **群組與身分雙白名單（Fail-Closed）**：只接受指定 `ALLOWED_CHAT_ID` 中，由**群主（Creator）**本人發出的純文字訊息，自動排除其他成員、Bot 與頻道身份。
3. **機密樣式攔截（Secret Blocking）**：收訊與回訊前皆掃描常見金鑰樣式（`sk-`、`ghp_`、`AIza`、`BEGIN PRIVATE KEY`、Telegram Bot Token、`password/token/api_key` 等），命中即拒收／不回送。
4. **高風險指令前綴阻擋**：訊息本文若以高風險動詞開頭（如 `delete`、`pay`、`purchase`、`grant`、`log in`、`刪除`、`付款`、`授權` 等），一律攔截。
5. **冪等與防重複送出（Idempotent Delivery）**：透過 `LockService` 防止併發重複寫入；回送結果前先標記 `attempted`，成功後標記 `sent`，不刪除或覆蓋 Drive 原始檔案。
6. **零硬編碼憑證**：所有 Bot Token、Chat ID、Folder ID 皆存於 GAS **Script Properties**，程式碼本身不含任何敏感資訊。

---

## 快速部署指南（5 分鐘上線）

### 1. 建立 Google Apps Script 專案
1. 前往 [script.google.com](https://script.google.com/) 建立新專案（例如 `AgentCouncil GAS Relay`）。
2. 將 [`gas/Code.gs`](gas/Code.gs) 完整貼入 `Code.gs` 並儲存。

### 2. 部署為 Web App
1. 點擊右上角 **「部署」→「新增部署作業」**，類型選 **「網頁應用程式」**。
2. 設定：
   - **執行身分**：我（Me）
   - **誰可以存取**：所有人（Anyone，供 Telegram 伺服器推送 Webhook）
3. 部署並完成 Google Drive 授權後，複製產生的 **Web App URL**（`https://script.google.com/macros/s/.../exec`）。

### 3. 設定 Script Properties（專案設定 → 指令碼屬性）
參考 [`config.example.json`](config.example.json)，在 GAS 的「指令碼屬性」填入以下欄位：

| 屬性名稱 | 說明 | 必填 |
| :--- | :--- | :---: |
| `ALLOWED_CHAT_ID` | 允許的 Telegram 群組 ID（例如 `-100xxxxxxxxxx`） | ✅ |
| `TOKEN_PRIMARY` | 主 Bot Token（負責多數 Agent 與 `/tagall`） | ✅ |
| `TOKEN_SECONDARY` | 副 Bot Token（選用，負責獨立 Agent 如 `muse`） | 選填 |
| `BOT_PRIMARY_USERNAME` | 主 Bot 帳號名稱（不含 `@`） | ✅ |
| `BOT_SECONDARY_USERNAME` | 副 Bot 帳號名稱（不含 `@`） | 選填 |
| `WEB_APP_URL` | 步驟 2 複製的 Web App URL | ✅ |
| `WEBHOOK_SECRET` | 自訂隨機字串，用來保護 Webhook 端點 | ✅ |
| `OWNER_USER_ID` | 群主的 Telegram 數字 ID（留空會自動向 Telegram 查詢並快取） | 選填 |
| `QUEUE_ROOT_ID` | Google Drive 中 `AgentCouncil/queue` 資料夾 ID（留空會自動建立/尋找） | 選填 |

### 4. 綁定 Webhook 與設定回傳觸發器
1. 在 GAS 編輯器上方下拉選單選擇 `setupWebhooks` → 點擊 **「執行」**，確認執行記錄回傳 `"ok": true`。
2. 點擊左側 **「觸發條件（鬧鐘）」→「新增觸發條件」**：
   - 函式：`pollResults`
   - 事件來源：時間驅動 → 分鐘計時器 → **每分鐘**

### 5. 驗證
在 Telegram 群組發送 `/status`，1 分鐘內收到 `GAS cloud relay is active and healthy.` 即代表部署成功。

---

## 檔案結構

```text
agent-council-relay/
├── README.md              # 英文版說明（預設首頁）
├── README.zh-TW.md        # 繁體中文版說明
├── gas/
│   └── Code.gs            # Google Apps Script 雲端中繼主程式（零硬編碼）
├── config.example.json    # Script Properties 設定欄位範本
├── .gitignore
└── LICENSE                # MIT License
```

---

## License

MIT
