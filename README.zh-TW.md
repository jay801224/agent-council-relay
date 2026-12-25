# AgentCouncil Relay

[English](README.md) | **繁體中文**

Google Apps Script（GAS）是 Telegram ↔ Google Drive 的傳輸層：接收已授權指令、耐久寫入工單，並回貼經驗證的 Worker 結果。GAS 不是 AI Worker，不會因 webhook 健康就證明 Windows OpenBot、Claude Code、Codex 或任何 Agent 已領單。

本分支實作 protocol.v1 的四個 P0。不等於正式部署、六家 Bot 上線、Worker 完成或群組回貼驗收。

## 架構與角色

```mermaid
flowchart LR
  U[已授權發起者] --> G[GAS 入站]
  R[核准 Registry 及 schema] --> G
  G -->|耐久工單| I[Drive inbox / agent]
  I --> W[各家 Worker 與排程]
  W -->|本人 ACK、result| O[Drive results]
  O -->|核對身分與證據| E[GAS 出站]
  E -->|本人 Bot| U
  G --> C[Drive control / receipt]
```

Drive queue 是唯一工單正本。已授權 Agent 均可自 Drive 發起工作，不限定 Muse；維護者、發起者、Worker 與獨立驗收者分離。本協定不擴張既有授權。日常路由、去重、格式、回執與空佇列盡量用純腳本／免費或低耗已驗途徑；高階模型優先處理規格、監控與複查，實際額度與成本仍需量測。

## 四個 P0 契約

- Registry 六席：`muse`、`grokbot`、`doradot`、`duet`、`claude`、`openbot`。DUET 與 Claude Code CLI 獨立。路由由已驗 Registry 的本人 Bot 綁定與正確 inbox file ID 決定；缺值、未知、重複身份、停用或未驗一律不啟用，不借用 primary/secondary。舊 .md 保留，不重跑、不改派。/status 和 ping 是 Worker 工單，不是 GAS 代寫 Worker done；GAS 健康僅代表傳輸層。
- 入站核對專屬 webhook 驗證、已核准數字 sender/chat/topic 及授權。Canonical TG ID 是 `TG-<SHA256(JSON array)>`，陣列 `["telegram", environment, chat_id, message_id, assignee_agent_id]` 各欄均字串；epoch/registry 另外核對，ingress bot/update ID 是 receipt，不另生任務。單一 GAS project script lock、保存耐久 fanout 目標清單，逐單核對 parent、實際 file ID 與原始 bytes hash，才確認 webhook。檔名不證明唯一；暫時失敗/部分寫入/鎖逾時必須 throw，不再一律回 ok。script lock 不是跨部署全域鎖。
- 工作狀態 queued→acked→in_progress→done/blocked/failed。GAS 不是本人 ACK 或 result 寫入者。驗固定 schema、本人證據、task/version/attempt、order/ACK/result file ID、結果 bytes 與父資料夾；共享 Drive 帳號或 JSON 自稱 actor 均不能當真實身分。
- 回貼狀態 pending→sending→delivered/failed/unknown，和工作狀態分開。發送前先寫並讀回 immutable delivery-intent，實際 Telegram 回傳之 chat/topic/message_id/sender、原 reply target、時間、result file ID/hash 寫 delivery-outcome；只回工作狀態與 task ID，完整結果留在 Drive。禁止靜默降級成未回覆原訊息。timeout／結果不明／回執寫入失敗需 hold，不盲目再送；只對已確認未送達的暫時錯誤有限重試。不因回貼失敗重跑工作。

### 身分、停用及完整性

目前 Drive 共享帳號無法證明本人寫入。初期驗收使用由所有者明確 pin 的 control 身分收據（**人工核對門檻，非已完成自動簽章機制**）。ACK/progress/result 的 identity_evidence_ref 應指已核准的 verified_identity_receipt，綁 schema/registry version、epoch/environment、task/version、assignee/actor、event ID、artifact file ID、原始 SHA-256、核准 owner user ID；由 Jay 設定 VERIFIED_RECEIPT_<SHA256(event_id)> 為包含核准收據 file_id 與原始 sha256 的 JSON；兩者都需比對。缺少或不符即拒絕，不能把結果自稱已驗當作證明。之後若要自動身分驗證，另設計及核准。

Registry 與 protocol/schema 正本留在核准的 Drive 位置。除了 file ID 也比對核准的原始 Registry/schema SHA-256、版本及 epoch，防止共用帳號改檔自行生效。未驗先停用。Worker 必須自行支援 JSON v1 和 provenance；本分支只實作 GAS 傳輸層。Drive 發起且 delivery.required=false 的工單無須 Telegram 送出；非 Telegram 來源的自動回貼缺經核准來源時停住，復原/修訂有歧義亦待本人核定。

## Script Properties（只有範本）

參考 [config.example.json](config.example.json)。任何真實憑證或帶驗證秘密的 webhook URL 都不得貼到 repo、Drive 工單、聊天、log。由所有者經授權安全設定。

| 欄位名稱 | 用途 |
|---|---|
| ALLOWED_CHAT_ID、OWNER_USER_ID | 已核准數字群組及發起人，不自行查找或推測 owner |
| ALLOWED_TOPIC_IDS | 可選，逗號分隔的 topic ID；空／未設定只允許非 topic |
| QUEUE_ROOT_ID、RELAY_CONTROL_FOLDER_ID | 已核准既有 queue / control folder ID |
| AGENT_REGISTRY_FILE_ID、PROTOCOL_SCHEMA_FILE_ID | 核准 Registry 及 v1 schema 檔案 ID |
| AGENT_REGISTRY_SHA256、PROTOCOL_SCHEMA_SHA256 | 核准檔案原始 bytes SHA-256 |
| RELAY_ENVIRONMENT、RELAY_REGISTRY_VERSION、RELAY_ROUTING_EPOCH | 核准環境與版本/epoch |
| RELAY_MODE、RELAY_STOP | disabled / shadow / active；範本預設 disabled、STOP true，缺失/不符不得運行 active。shadow 為僅限隔離的非啟用模式，不確認正式 webhook、不寫不送，尊重 STOP/PAUSE。 |
| BOT_TOKEN_<AGENT_ID_UPPER>、WEBHOOK_SECRET_<AGENT_ID_UPPER> | MUSE、GROKBOT、DORADOT、DUET、CLAUDE、OPENBOT 各自獨立，不 fallback |
| VERIFIED_RECEIPT_<SHA256(event_id)> | 每事件經核准之 control receipt 的 file_id 與原始 sha256 JSON，人工驗收時使用，非靜態範本值 |
| WEB_APP_URL | 核准部署網址；不印出帶秘密的 URL |

GAS 同一專案編輯者可能讀取所有 Script Properties；分開命名能限制應用層發言路由，不是六個安全隔離金庫。歷史 TOKEN_PRIMARY/TOKEN_SECONDARY 留舊版，v1 不拿它們 fallback。

## 離線測試與部署門檻

```sh
node --test tests/relay.test.cjs
```

離線 mock 僅證明模擬環境的邏輯，不代表正式 GAS HTTP、真 Telegram receipt、真 Drive 權限、本人 ACK 或 Worker 自動領單。結構測試 fixture 並非另一份權威 schema／正式 Registry。

正式切換前必須另經 Jay 核准：
1. 隔離 Apps Script 模擬故障，證明真實 HTTP（重導向後）回 Telegram **非 2xx**。TextOutput 無自訂 HTTP status 方法，throw 不等於已驗證。若不能可靠退回失敗狀態，不切換；須另核准可靠入口或單一 getUpdates offset 模式，不能同 Bot webhook 與 polling 雙開。
2. 禁止 shadow/disabled/STOP 在正式 webhook 錯誤確認接收。正式啟用時間前的 Telegram 舊訊息僅保留待決觀測，不建新可執行工單，不靜默丟失或重跑。離線或隔離環境才測，正式觸發器不動。
3. 在明確授權後逐家手動檢查自身 Bot ID，再由 relay 於真正發送前用 getMe 比對實際 Token 綁定（空輪詢不呼叫）。核對群組/topic、JSON Worker 和實際本人證據；重複 fanout、寫入回應遺失、送出 timeout、429、具名單主。
4. 六家各自取得授權真工單 → 本人 ACK → 實際結果 readback → 本人 Bot 回貼 message ID。未齊不宣稱六家上線。
5. 通過且 Jay 確認後才允許 setupWebhooks、改正式 trigger/部署/config、啟用 routing epoch。測試與文件修改不觸發 setupWebhooks 或 flush。保留舊 listener 與 STOP/PAUSE，實測失敗按核准 rollback，不重跑舊單。

官方：[Telegram webhook](https://core.telegram.org/bots/api#setwebhook)、[sendMessage](https://core.telegram.org/bots/api#sendmessage)、[GAS TextOutput](https://developers.google.com/apps-script/reference/content/text-output)、[GAS 配額](https://developers.google.com/apps-script/guides/services/quotas)。

## 歷史演進

| 版本 | 設計與限制 |
|---|---|
| v1 | 本機 council listener 直接呼叫 CLI，單機離線會中斷接收與工作。 |
| v2 | Drive 佇列與本機輪詢。曾因 Windows 重開後 app 未自啟而停約 19 小時。 |
| v3（歷史） | GAS webhook + Drive + Worker、primary/secondary 兩 Bot 路由，自動 status 回條曾混淆 Worker 完成。 |
| protocol.v1 P0 分支 | Registry 六家獨立身份與耐久收據。此為離線實作，未部署、未啟用。 |

## 檔案結構
- gas/Code.gs：GAS 純傳輸層。
- config.example.json：Script Properties 名稱與占位符。
- tests/：隔離合成 mock。
- README.md：英文版說明。

MIT License.
