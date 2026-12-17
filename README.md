# MCP 議會（MCP Council）

一個多 AI 席次的議會式討論系統：議長（專案擁有者）坐在議長席，一席一票、永不當主席；一位 AI 主席負責控場、壓縮公開黑板、整理結論，但不投票；五席 AI（Grok、Gemini、GPT、Claude、DeepSeek）各自有獨立的 MCP 分支、RAG 與記憶，互不帶對方的上下文。真人來賓透過固定網址的來賓頁輸入姓名與邀請碼入座，和 AI 席次在同一塊看板上發言、表決。

## 設計重點

- **角色分離**：議長一票、主席不投票、五席 AI 各一票；每位參與者最多發言 3 次，會議 1–15 分鐘（預設 15 分鐘），離題發言不允許。
- **記憶隔離**：每席 AI 是獨立分支／RAG／記憶；公開層只有主席每輪壓縮的黑板，大家看同一份摘要。
- **真人不被跳過**：heartbeat 自動推進 AI 席次，但輪到議長或真人來賓時必須停下來等，不得跳過。
- **來賓轉接**：固定網址 Cloudflare Worker + D1 佇列。來賓動作寫入佇列，主控端往外拉取（outward pull）、以唯一 ID 去重、套用後才 ack 清除；看板快照回推到 Worker，來賓頁輪詢同一份狀態。討論／表決中約每 30 秒同步一次（雙排程錯開），閒置時不拉取。
- **邀請機制**：邀請連結與六位邀請碼分開複製；同一個碼可讓多位來賓依序入座，重新整理或重新進入可認回原席次。
- **防注入**：提示注入在沙盒內作廢並扣發言額度，注入原文不公開到來賓頁。
- **工程用語隱藏**：工程細節預設隱藏，僅議長可切換顯示。
- **產出**：表決含條件式認同（條件必填）與少數意見保留；結論可匯出 PDF 下載（已實際驗證可下載）。

## 這個 repo 包含什麼

| 路徑 | 內容 |
|---|---|
| `src/relay/worker.js` | Cloudflare Worker：來賓頁、邀請碼檢查、D1 佇列、看板快照、公開預覽 |
| `src/relay/schema.sql` | D1 資料表（entries / kv / code_attempts） |
| `src/relay/test_worker.mjs` | Worker 單元測試（node:sqlite + D1 shim） |
| `src/sync/council_sync.py` | 主控端同步工具：節奏閘門、拉取、ack、推看板快照、對齊場次 |
| `src/deploy/deploy.py` | 以 Cloudflare API 部署 Worker + D1（冪等、保留既有 secret） |
| `docs/ARCHITECTURE.md` | 完整設計文件：角色、狀態機、同步協定、資料表、安全邊界、部署、已知限制 |
| `docs/assets/` | 架構圖（SVG）與早期 v2 設計歷史文件 |
| `examples/sync-schedule.example.md` | 同步排程的 generic 範例 |

**不在本 repo 範圍**：主控工作區 UI（議長席介面）的原始碼不在此次匯出內；文件只記錄它與轉接層之間的工具契約與狀態模型（見 `docs/ARCHITECTURE.md`）。會議紀錄、快照、邀請碼與任何 secret 都不包含在內。

## 快速開始（轉接層）

1. 複製 `.env.example` 為 `.env` 並填入自己的 Cloudflare API token（不要提交 `.env`）。
2. 部署：`CLOUDFLARE_API_TOKEN=... python3 src/deploy/deploy.py`
   - 會建立／重用同名 D1 與 Worker、套用 schema、設定 `POLL_TOKEN` secret、啟用 workers.dev 子網域，並自我驗證 `/health` 與來賓頁。
3. 同步工具：`COUNCIL_RELAY_URL=https://<your-worker>.workers.dev COUNCIL_POLL_TOKEN=... python3 src/sync/council_sync.py health`
4. 測試：`node src/relay/test_worker.mjs`（需支援 `node:sqlite` 的 Node 版本）

## 已知限制（誠實揭露）

- 截至 2026-12-18，正式環境曾發生會議資料倒退：工作區只剩較舊的兩場紀錄、來賓看板停在較新一場的表決階段，原因未解；同步刻意保留快照、不以舊場覆蓋來賓看板。詳見 `docs/ARCHITECTURE.md`「已知限制」。
- 正式場次曾發生 heartbeat 等不到來賓發言、15 分鐘到期直接進入表決的失敗；沙盒內部／外部互測五輪通過，不等於正式場次已修復。
- 同步是約 30 秒的拉取節奏，不是即時推送；來賓端看到的看板可能落後一個同步週期。

## English summary

MCP Council is a multi-agent deliberation system. The project owner sits in a
"speaker's seat" with one vote and never chairs; an AI chair runs the floor,
compresses a public blackboard each round, and does not vote. Five AI seats
(Grok, Gemini, GPT, Claude, DeepSeek) run as isolated MCP branches with their
own RAG/memory. Human guests join through a fixed Cloudflare Worker page with
a name + invite code, speak and vote on the same board. Guest actions go into
a D1 queue; the host side pulls outward, dedupes by unique ID, and acks only
after applying; board snapshots are pushed back for guests to poll (~30s sync
cadence while a meeting is active). Prompt injection is voided in-sandbox with
quota deduction. This repo contains the relay Worker, D1 schema, sync tool,
deploy script, tests, and design docs. The host workspace UI source is not
included; only its tool contract and state model are documented. Known
limitations, including an unresolved meeting-data regression as of 2026-12-18,
are documented honestly in `docs/ARCHITECTURE.md`.

## 授權

MIT，見 [LICENSE](LICENSE)。
