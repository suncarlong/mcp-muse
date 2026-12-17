# MCP 議會 — 完整設計文件

本文件記錄 MCP 議會的工程細節與整體設計。主控工作區 UI（議長席介面）的
原始碼不在本 repo 範圍內；本文件記錄它的角色規則、狀態模型，以及它與
來賓轉接層之間的工具契約。轉接層（Cloudflare Worker + D1）、同步工具與
部署腳本的原始碼都在本 repo 內。

架構圖見 `docs/assets/`：

- `mcp-council-framework.svg` — 框架總覽（主控／五席／轉接／參與者）
- `mcp-council-architecture-detailed.svg` — 分層架構
- `mcp-council-tech-stack.svg` — 各層技術棧
- `mcp-council-gui-architecture-en.svg` — GUI 架構（英文）
- `architecture-v2-historical.html` — 早期 v2 單核多角色設計（歷史文件，
  部分參數已被現行設計取代）

## 1. 場景與角色

一場會議的參與者：

| 角色 | 票數 | 職責 |
|---|---|---|
| 議長（專案擁有者） | 1 | 在主控工作區的議長席；開場、定主題、確認決策模式、刪除／換碼、行動清單勾選。**永不當主席** |
| AI 主席 | 0 | 控場、輪次推進、每輪壓縮公開黑板、整理結論與行動清單。**不投票、不表立場** |
| 五席 AI（Grok / Gemini / GPT / Claude / DeepSeek） | 各 1 | 各自獨立 MCP 分支、獨立 RAG、獨立記憶；不帶其他席次或前場會議的記憶 |
| 真人來賓 | 各 1 | 經固定網址來賓頁入座；參與者視角只有入座／發言／表決，無主控操作 |

會議規則：

- 每位參與者最多發言 3 次；會議長度 1–15 分鐘，預設 15 分鐘。
- 離題發言不允許；提示注入在沙盒內作廢並扣發言額度，注入原文不公開
  到來賓頁（看板快照中以遮罩文字取代）。
- heartbeat 自動推進 AI 席次，但輪到議長或真人來賓時必須停下來等，
  不得跳過真人；輪到真人時看板要有明確的發言提醒。
- 決策模式由主席建議、議長確認後鎖定：規劃型多數決（清單勾選）、
  議題型認同／反對／條件式認同（條件必填）、或混合兩段式。
  棄權獨立計入票數；少數意見保留在結論中。
- 工程用語預設隱藏，僅議長可切換顯示；來賓頁不出現工程詞彙。
- 結論可匯出 PDF 並實際下載（已由議長確認可下載）。

## 2. 系統分層

```
主控工作區（議長席 UI + 會議狀態後端）   ← 原始碼不在本 repo
        │  工具契約：getstate / postrelayentry / restoreclosedmeeting / briefchair …
        │  同步工具往外拉（outward pull），不開入站連線
        ▼
同步工具 council_sync.py（主控端）        ← src/sync/
        │  HTTPS + Bearer POLL_TOKEN
        ▼
Cloudflare Worker + D1（固定網址）        ← src/relay/
        │  來賓頁輪詢看板快照
        ▼
真人來賓瀏覽器（參與者視角）
```

設計取捨：早期曾嘗試即時隧道（tunnel）保持連線，穩定性不足，改為
「固定網址 Worker + D1 佇列 + 主控往外拉」。延遲可接受（約 30 秒
同步節奏），但訊息不得遺失或重複套用——這是佇列設計的核心要求。

## 3. 會議狀態機

階段（phase）：

- `locked`（等候室）：主題已鎖定、等待來賓到齊；同步節奏 1 分鐘。
- `discussing`：討論中，依席次輪流發言，主席每輪壓縮黑板；
  同步節奏約 30 秒。
- `voting`：表決中；同步節奏約 30 秒。
- `closed`：散會，看板保留結論；同步回到閒置（不拉取）。

同步節奏由 `council_sync.py begin` 的閘門控制：討論／表決閘門 30 秒、
等候室 1 分鐘、已散會或無會議時不拉取、僅每 10 分鐘做一次新場次檢查
（以防開場喚醒遺失）。開新場次與確認開始討論時，工作區會另外喚醒一次
`begin --force` 立即同步。實務上以兩條錯開 30 秒的每分鐘排程敲門，
達成討論中約 30 秒拉取；`begin` 取得的鎖（TTL 150 秒）防止兩輪重疊，
結束時以 `end <token>` 釋放，過期鎖自動失效。generic 排程範例見
`examples/sync-schedule.example.md`。

## 4. 同步協定（轉接層）

Worker 是薄層：不做會議邏輯（席號、發言順序、計票都由主控工作區決定，
結果以看板快照回推）。

來賓端路由：

| 路由 | 說明 |
|---|---|
| `GET /` | 來賓頁：輸入姓名 + 邀請碼入座 |
| `GET /preview` | 公開預覽：只有主題／階段，不含姓名、發言、票數細節、結論或 PDF |
| `POST /entry` | 來賓動作入列：邀請碼檢查後以 `dedupeKey` 去重寫入佇列 |
| `GET /board?code=` | 看板快照 + 近期條目處理狀態 |

主控端路由（一律需 `Authorization: Bearer <POLL_TOKEN>`）：

| 路由 | 說明 |
|---|---|
| `GET /pull?cursor=` | 拉未 ack 條目（舊到新，預設 50、上限 200） |
| `POST /ack` | 標記已套用（seq 或 dedupe key） |
| `POST /state` | 寫入看板快照 JSON |
| `POST /config` | 對齊本場 `{joinCode, meetingId}` |
| `GET /health` | 健康檢查 + 未 ack 數 |

協定要點：

- **唯一 ID 去重**：`entries.dedupe_key` 為 UNIQUE，`INSERT OR IGNORE`
  使來賓重試（網路失敗重送同一 key）不會重複入列。
- **ack 才清**：條目被主控套用後才 ack；未 ack 的下輪重拉，不重複套用
  由去重與套用端冪等共同保證。已 ack 條目保留 7 天後由排程清理。
- **防串場**：條目帶 `meetingId`；與目前會議不同的條目直接 ack 不套用。
  看板快照推入時若場次已過期，Worker 回 409，主控重新對齊新場後重組，
  不硬推舊場。
- **邀請碼**：連結與六位碼分開複製；同一碼可多位來賓依序入座，系統
  自動配席（不讓來賓選 AI 席名）。重新整理／重新進入以裝置雜湊認回
  原席。猜碼防護：同一 IP 雜湊 10 分鐘內失敗 30 次即限速
  （`code_attempts` 表，只存雜湊不存原始 IP）。
- **Fail closed**：未設定 `POLL_TOKEN` secret 時主控路由一律 401；
  未設定邀請碼時來賓讀寫一律 403 且不儲存任何東西。
- **看板快照（v6）**：含 meetingId、topic、phase、round、durationMin、
  expectedHumans／arrivedHumans、chairRole、agenda、compressedBoard、
  turnSeatNo／turnName、decisionMode（與建議值）、seats、statements
  （注入發言遮罩）、voteOptions、tally（棄權一律列出）、stanceTally
  （混合模式）、conditions、actionItems、resultSummary、announcement、
  pdfUrl／pdfFilename、i18n（中英對照，原文不變沿用舊譯文）。
  來賓頁與主控看板呈現同一份狀態：席次、順序、人數、黑板、發言、票數。

## 5. 資料表（D1）

見 `src/relay/schema.sql`：

- `entries`：佇列本體。`seq` 自增主鍵、`dedupe_key` UNIQUE、`kind`
  （seat／statement／vote／skip）、`actor_name`、`content`、`choice`、
  `guest_hash`（認席雜湊）、`meeting_id`、`stance`、`condition`、
  `created_at`、`acked_at`。索引 `idx_entries_pending (acked_at, seq)`。
- `kv`：`join_code`、`meeting_id`、看板快照 JSON、`board_updated_at`。
  設定放 KV 使邀請碼可逐場輪換而不必重新部署 Worker。
- `code_attempts`：邀請碼猜測限速（IP 雜湊 + 時間）。

主控工作區端的狀態模型（原始碼不在本 repo，僅記錄模型）：meetings、
statements、votes、relay_entries、seat_claims、action_items、
private_notes（各席私有記憶）、join_attempts。

## 6. 主控工作區工具契約

同步流程透過下列工具與工作區互動（名稱與語意）：

- `briefchair`：議長向主席定主題、討論時間、表決選項、預期來賓數；
  確認後鎖定主題與決策模式。
- `getstate`：取得最新會議（或指定 meetingId）的完整狀態，用於組看板
  快照與核對場次。
- `postrelayentry`：把一筆來賓條目套用到會議（kind／actorName／
  content／choice／dedupeKey／guestHash 原樣傳；vote 另帶 stance 與
  condition，條件式認同缺條件會被後端擋下不計票）。成功後才 ack。
- `restoreclosedmeeting`：當工作區會議清單為空、或最新會議主題與上一份
  快照不同且快照 phase=closed 時，以快照重建已散會紀錄（同主題已存在
  則不重複還原）。**非 closed 的快照不走此路徑。**
- heartbeat 排程動作：每分鐘推進 AI 席次（等真人時停住）。

一輪同步的標準順序：`begin` 閘門 → `pull` 拉條目 → `getstate` 核對
最新會議（必要時還原已散會紀錄）→ 場次未散會且有邀請碼時 `set-config`
對齊 → 逐筆套用並 ack → 狀態有變化時組快照 `push-state` → `end` 釋放鎖。
無條目且無變化時安靜結束。散會快照推完後閘門自動回到閒置。

## 7. 安全邊界

- 主控端不開入站連線：所有同步都是主控往外拉，Worker 只是佇列與看板。
- `POLL_TOKEN` 只存在 Worker secret 與主控端環境變數／本機 secret 檔，
  不進版控、不出現在日誌與回報中；同步工具不印 token 與邀請碼。
- 參與者視角無主控操作：刪除、換碼、模式確認、行動清單勾選只有議長
  在主控視角能做；外部看板不提供這些操作。
- 公開預覽（`/preview`）只露主題與階段，不露姓名、發言與結論。
- 注入發言在快照中遮罩，原文不推到來賓頁。
- 部署腳本以 `keep_bindings` 保留既有 Worker secret，避免重新部署洗掉
  secret 導致 webhook／同步失效；部署後驗證 secret 名稱齊全（只看名稱、
  不讀值），缺漏即報失敗。

尚未完成／未驗證的硬化項目（誠實揭露）：server 核發的席次 token、
Worker 端完整的 phase／選項驗證、拒絕回饋、邀請碼傳輸硬化、
離席／假席回收、唯讀散會碼、佇列上限與 pull-until-empty、保留名稱檢查、
快照截斷提示。

## 8. 部署方式

前置：Cloudflare 帳號（Workers + D1）、一組 API token。

```bash
cp .env.example .env   # 填入自己的值，不要提交
CLOUDFLARE_API_TOKEN=... python3 src/deploy/deploy.py
```

`deploy.py` 是冪等的：依名稱重用或建立 D1 與 Worker、套用 schema
（含舊表欄位遷移）、上傳 Worker（保留既有 secret 綁定）、產生或重用
本機 `POLL_TOKEN` 並寫入 Worker secret、啟用 workers.dev 子網域、
設定每日清理排程，最後自我驗證：`/health` 帶 token 回 200、不帶 token
回 401、來賓頁可開、假邀請碼被擋（403）。可選環境變數：
`CLOUDFLARE_ACCOUNT_ID`（多帳號時指定）、`COUNCIL_WORKER_NAME`
（Worker／D1 名稱，預設 `council-relay`）。

同步工具：

```bash
COUNCIL_RELAY_URL=https://<your-worker>.workers.dev \
COUNCIL_POLL_TOKEN=... \
python3 src/sync/council_sync.py health
```

`COUNCIL_POLL_TOKEN` 也可改放 `src/sync/.secrets/poll_token`（權限 600，
已被 `.gitignore` 排除）。

測試：`node src/relay/test_worker.mjs`（以 `node:sqlite` 真實 SQLite +
D1 shim 跑正式 schema 驗證 Worker 行為）。

## 9. 已知限制與失敗紀錄

以下為截至 2026-12-18 的真實狀態，不做修飾：

1. **會議資料倒退（未解）**：正式環境曾出現工作區會議清單只剩較舊的
   兩場（第 13、12 場），第 14、15 場不在清單；但 Worker 與看板快照
   仍停在第 15 場表決階段（round 2）。因快照 phase 非 closed，不符合
   `restoreclosedmeeting` 條件；同步刻意不以舊場覆蓋來賓看板、不
   set-config、保留快照與備份，閘門因此持續以表決節奏敲門。風險：
   若來賓在第 15 場投票，條目可能因 meetingId 與工作區最新會議不符
   而被 ack 丟棄。根因（刪除／回退／資料不一致）尚未查明。
2. **正式場次 heartbeat 失敗（曾發生）**：一場正式會議中，看板發言與
   發言者一度不可見、上一輪黑板殘留；修復後沙盒內部／外部互測五輪
   通過，但正式場次並未因此得救——heartbeat 等候來賓、對方未發言也
   未跳過，15 分鐘到期直接進入表決，AI 席與來賓都沒有實質討論。
   教訓：沙盒通過不等於正式場次修復；等待真人的提醒、到期警告、
   延長／跳過／提前表決的處理仍需補強並在正式路徑驗證。
3. **紀錄消失前例**：更早一場已完成表決的會議曾在工作區消失、Worker
   保留散會看板，靠快照還原重建；根因同樣未明。這是「永遠不要用空的
   工作區狀態覆蓋 Worker 快照」這條規則的由來。
4. **非即時同步**：約 30 秒拉取節奏，來賓看到的狀態可能落後一個週期；
   這是刻意取捨（延遲可接受、遺失不可接受）。
5. **主控 UI 不在本 repo**：議長席介面與會議狀態後端的原始碼未匯出，
   本文件只記錄契約與模型；要完整重現系統需自行實作主控端。
