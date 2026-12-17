# 同步排程範例（generic）

主控端同步不需要常駐連線，用排程敲門即可。以下為概念範例，請依自己的
排程系統（cron、systemd timer、雲端排程等）改寫；路徑與喚醒方式都是
placeholder。

## 節奏

- 兩條每分鐘排程，錯開 30 秒敲門，達成討論／表決中約 30 秒拉取一次。
  （若排程系統支援 30 秒間隔，一條即可。）
- 每次敲門先跑 `council_sync.py begin`：回 `due=false` 就安靜結束
  （另一輪同步進行中、或閒置未到檢查點）；`due=true` 才往下做，
  結束時（成功或失敗）跑 `council_sync.py end <token>` 釋放鎖。
- 閒置（無會議／已散會）時不拉取，只每 10 分鐘做一次新場次檢查；
  開新場次與確認開始討論時，主控工作區另外喚醒一次 `begin --force`。
- heartbeat（推進 AI 席次）是另一條每分鐘排程，呼叫主控工作區的
  推進動作；輪到真人時必須停住等待，不得跳過。

## 一輪同步的步驟（偽流程）

```text
begin                      # 閘門 + 鎖；due=false 直接結束
pull                       # 拉未 ack 來賓條目
getstate                   # 核對主控工作區最新會議
                           # （快照 phase=closed 且主題不同時先還原散會紀錄）
set-config <id> <code>     # 場次未散會時對齊邀請碼（碼不寫入日誌）
for each entry:
    if entry.meetingId != current: ack（不套用，防串場）
    else: postrelayentry 套用 → 成功後 ack
push-state snapshot.json   # 狀態有變化才推看板快照 v6；409 時重新對齊
end <token>                # 釋放鎖
```

## 環境變數

```bash
COUNCIL_RELAY_URL=https://<your-worker>.workers.dev
COUNCIL_POLL_TOKEN=<your-poll-token>
```

邀請碼、token 與會議快照都不要寫入排程定義或日誌。
