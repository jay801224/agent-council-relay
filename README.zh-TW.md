# AgentCouncil Relay

[English](README.md) | **繁體中文**

Google Apps Script（GAS）是 Telegram ↔ Google Drive 的單一排程輪詢傳輸層：拉取已授權指令、耐久寫入工單，再由各家本人 Bot 回貼經驗證的結果。GAS 不是 AI Worker；輪詢健康不等於 Worker 已領單。

本分支實作 protocol.v1 四個 P0，依 Jay 的隔離 HTTP 實驗調整入站方式，未正式切換或驗證六家上線。

## 架構與角色

```mermaid
flowchart LR
  U[已授權發起者] --> T[Telegram updates]
  T -->|單一 pollRelay| G[GAS 輪詢轉接]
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
- 入站 **POLLING_ONLY**，不提供 doPost/doGet 收件，不設 setupWebhooks。單一排程入口 `pollRelay` 依序執行 `pollUpdates`、`pollResults`，程式不自動安裝觸發器。各已啟用並到期的 Bot 使用自己的 token：getMe 查實際身分、getWebhookInfo 的 url 必須為空，再 POST getUpdates（limit=10、timeout=0、allowed_updates=["message"]）。驗核准數字 sender/chat/topic、路由，拒絕 Bot、轉傳、automatic/via_bot、錯誤指令 mention。Canonical TG ID 仍由 `["telegram", environment, chat_id, message_id, assignee_agent_id]` 字串陣列 SHA-256；epoch/version 另核對。單一 GAS script lock，耐久 fanout 與每單 ID、父夾、原始位元組查回。含忽略／舊更新，每筆先持久化最小、不含秘密的 control receipt，讀回才推進該 Bot cursor。失敗不跨越當筆 update，其他 Bot 獨立；拒絕無效批次、409、現有 webhook、身分不符，429 依 retry_after 退避。不用負 offset 或丟棄清積壓；沒有跨專案全域鎖。
- 工作狀態 queued→acked→in_progress→done/blocked/failed。GAS 不是本人 ACK 或 result 寫入者。驗固定 schema、本人證據、task/version/attempt、order/ACK/result file ID、結果 bytes 與父資料夾；共享 Drive 帳號或 JSON 自稱 actor 均不能當真實身分。
- 回貼狀態 pending→sending→delivered/failed/unknown，和工作狀態分開。發送前先寫並讀回 immutable delivery-intent，實際 Telegram 回傳之 chat/topic/message_id/sender、原 reply target、時間、result file ID/hash 寫 delivery-outcome；只回工作狀態與 task ID，完整結果留在 Drive。禁止靜默降級成未回覆原訊息。timeout／結果不明／回執寫入失敗需 hold，不盲目再送；只對已確認未送達的暫時錯誤有限重試。不因回貼失敗重跑工作。

### Pull cursor 與復原

內部 `POLL_OFFSET_<AGENT_UPPER>` JSON 綁定 environment、registry version、routing epoch、agent/bot ID、游標世代 generation、next_offset、已提交的 pull receipt file ID/hash、提交時間，不手動填寫或重設。使用正 offset 前核對前次收據原始 SHA-256、實際 ID 與父夾；下一次 getUpdates 才向 Telegram 確認較舊更新。工單或收據寫入/讀回失敗不得跨越該更新；以最後已核實 cursor、canonical task ID 去重復原。每家 `POLL_BACKOFF_<AGENT_UPPER>` 保存具身分綁定的退避期限。連續 5 天無提交新更新時改送 offset 0，避免 Telegram 超過一週無新更新時可能隨機重設 ID。重置世代由上一筆已核實收據決定，重複 update ID 不會誤用舊收據，首次持久化失敗時則沿用同一新世代；Telegram 更新最多保留 24 小時，不能補回上游已過期資料。範圍不符或不明狀態保留待查，不靜默重設。409 或確認 webhook 存在時鎖定 `POLL_HOLD_<AGENT_UPPER>`，該家停止拉取與回貼，須由 Jay 另核准確認已無其他消費者後才能解除，不自動解除。單輪只向同輪入站核對成功的 Bot 嘗試回貼；暫時不明亦暫停該家回貼。啟用前的舊訊息只留下不可執行收據，不建新工單。

### 身分、停用及完整性

目前 Drive 共享帳號無法證明本人寫入。初期驗收使用由所有者明確 pin 的 control 身分收據（**人工核對門檻，非已完成自動簽章機制**）。ACK/progress/result 的 identity_evidence_ref 應指已核准的 verified_identity_receipt，綁 schema/registry version、epoch/environment、task/version、assignee/actor、event ID、artifact file ID、原始 SHA-256、核准 owner user ID；由 Jay 設定 VERIFIED_RECEIPT_<SHA256(event_id)> 為包含核准收據 file_id 與原始 sha256 的 JSON；兩者都需比對。缺少或不符即拒絕，不能把結果自稱已驗當作證明。之後若要自動身分驗證，另設計及核准。

Registry 與 protocol/schema 正本留在核准的 Drive 位置。除了 file ID 也比對核准的原始 Registry/schema SHA-256、版本及 epoch，防止共用帳號改檔自行生效。未驗先停用。Worker 必須自行支援 JSON v1 和 provenance；本分支只實作 GAS 傳輸層。Drive 發起且 delivery.required=false 的工單無須 Telegram 送出；非 Telegram 來源的自動回貼缺經核准來源時停住，復原/修訂有歧義亦待本人核定。

## Script Properties（只有範本）

參考 [config.example.json](config.example.json)。任何真實憑證都不得貼到 repo、Drive 工單、聊天、log。由所有者經授權安全設定。

| 欄位名稱 | 用途 |
|---|---|
| ALLOWED_CHAT_ID、OWNER_USER_ID | 已核准數字群組及發起人，不自行查找或推測 owner |
| ALLOWED_TOPIC_IDS | 可選，逗號分隔的 topic ID；空／未設定只允許非 topic |
| QUEUE_ROOT_ID、RELAY_CONTROL_FOLDER_ID | 已核准既有 queue / control folder ID |
| AGENT_REGISTRY_FILE_ID、PROTOCOL_SCHEMA_FILE_ID | 核准 Registry 及 v1 schema 檔案 ID |
| AGENT_REGISTRY_SHA256、PROTOCOL_SCHEMA_SHA256 | 核准檔案原始 bytes SHA-256 |
| RELAY_ENVIRONMENT、RELAY_REGISTRY_VERSION、RELAY_ROUTING_EPOCH | 核准環境與版本/epoch |
| RELAY_MODE、RELAY_STOP | disabled / shadow / active；範本預設 disabled、STOP true，缺失/不符不得運行 active。shadow 為僅限隔離的非啟用模式，不拉取 Telegram 更新、不寫不送，尊重 STOP/PAUSE。 |
| BOT_TOKEN_<AGENT_ID_UPPER> | MUSE、GROKBOT、DORADOT、DUET、CLAUDE、OPENBOT 各自獨立，不 fallback |
| VERIFIED_RECEIPT_<SHA256(event_id)> | 每事件經核准之 control receipt 的 file_id 與原始 sha256 JSON，人工驗收時使用，非靜態範本值 |
| POLL_OFFSET_<AGENT_UPPER>、POLL_BACKOFF_<AGENT_UPPER>、POLL_HOLD_<AGENT_UPPER> | 內部收據游標、退避期限與衝突鎖，非靜態設定 |

GAS 同一專案編輯者可能讀取所有 Script Properties；分開命名能限制應用層發言路由，不是六個安全隔離金庫。歷史 TOKEN_PRIMARY/TOKEN_SECONDARY 留舊版，v1 不拿它們 fallback。WEB_APP_URL、WEBHOOK_SECRET_* 為歷史 webhook 設定，從新範本移除；本分支不刪、不改正式設定。

## 離線測試與部署門檻

```sh
node --test tests/relay.test.cjs
```

離線 mock 僅證明模擬環境的邏輯，不代表正式 GAS HTTP、真 Telegram receipt、真 Drive 權限、本人 ACK 或 Worker 自動領單。結構測試 fixture 並非另一份權威 schema／正式 Registry。

### 為何調整入站（2026-12-25 16:58 台北，Jay 隔離實測）
- 正常錯誤 secret：不跟跳轉 HTTP 302；跟隨 302 → 200 unauthorized。
- 隔離假故障：不跟及跟隨均 HTTP 200，GAS error HTML RELAY_NOT_ACTIVE。
- 兩個門檻均未通過。throw 不能保證 Telegram 收到非 2xx 重送；Telegram 不支援 webhook 重導向。Jay 核准 PR #1 改用單一 GAS getUpdates，正式環境不動。

### 另行核准後才能切換
1. 隔離環境逐家核實 getMe Bot ID/username、getWebhookInfo url 空白、群組/topic 及 Registry 綁定；測重複 fanout、忽略/舊更新收據、ID 重置、寫入失敗、409、429、回貼不明。合成測試不等於實際服務。
2. 確認舊 listener 與 trigger 停止，每 Bot/project 只有一個消費者。若有舊 webhook，須經 Jay 另外核准切換才能 deleteWebhook，且 drop_pending_updates=false。保留未處理更新、不並行、不靜默丟棄，分支測試不改正式設定。
3. 六家真實工單 → 本人 ACK → 結果及證據讀回 → 本人 Bot 回貼 message ID，驗 worker JSON 與身分證據；不支援或不明則 hold。
4. 驗 STOP/PAUSE 與 rollback。Jay 另行核准後只設一個 `pollRelay` time-driven trigger、啟用核准 routing epoch。免費額度優先，建議先每 10 分鐘試行（非 SLA）。本分支不建立觸發器、不刪 webhook、不啟用或部署正式環境。

### 免費優先預算
六家每 10 分鐘巡檢，每日 144 輪 × 六家 × 每家 3 次入站 UrlFetch（getMe/getWebhookInfo/getUpdates）≈ 2,592 次/日，未計回貼、重試、人工檢查。實測 API 配額及每日 trigger runtime（一般消費者／免費配額參考 90 分鐘/日；144 輪平均約 37.5 秒/輪）。Script Properties 共用 500 KB，order commit、身分釘選、delivery/cursor 持續占用容量；量測、接近上限安全停，另提治理與擴容，不自行刪除證據或繞過額度。

官方：[getUpdates](https://core.telegram.org/bots/api#getupdates)、[Update](https://core.telegram.org/bots/api#update)、[getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo)、[deleteWebhook](https://core.telegram.org/bots/api#deletewebhook)、[sendMessage](https://core.telegram.org/bots/api#sendmessage)、[Telegram webhook FAQ](https://core.telegram.org/bots/faq)、[Apps Script 配額](https://developers.google.com/apps-script/guides/services/quotas)、[installable triggers](https://developers.google.com/apps-script/guides/triggers/installable)。

## 歷史演進

| 版本 | 設計與限制 |
|---|---|
| v1 | 本機 council listener 直接呼叫 CLI，單機離線會中斷接收與工作。 |
| v2 | Drive 佇列與本機輪詢。曾因 Windows 重開後 app 未自啟而停約 19 小時。 |
| v3（歷史） | GAS webhook + Drive + Worker、primary/secondary 兩 Bot 路由，自動 status 回條曾混淆 Worker 完成。 |
| protocol.v1 P0 分支 | 單一 GAS getUpdates、Registry 六家獨立身分及耐久 pull/delivery receipt；離線實作，未部署、未啟用。 |

## 檔案結構
- gas/Code.gs：GAS 純傳輸層。
- config.example.json：Script Properties 名稱與占位符。
- tests/：隔離合成 mock。
- README.md：英文版說明。

MIT License.
