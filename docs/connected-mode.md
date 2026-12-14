# 在 Tako 看選定的 Codeaw 工作（Connected v1）

這是**選用、唯讀**的 Den 連線。Bridge 仍是工作狀態的唯一來源。沒有設定時不連 Den、不啟動心跳、不影響既有的 Codeaw App、ACP 或 Tailscale。配對不會打開新的 Bridge 監聽埠，也不需要把電腦的管理介面公開。

本次可驗收內容與仍關閉的能力見[分批驗收紀錄](connected-rollout.md)。

## 先確認兩端

1. Den 必須支援 `codeaw-readonly-v1`，由管理員顯式啟用 `TAKO_CODEAW_READ_ONLY=true` 或 `codeaw_read_only: true`。升級會把 Den 的 SQLite schema 升到 v7（v4 配對、v5 獨立服務、v6 工作通道、v7 連接器與手機請求），**先備份**。僅使用自己信任的 HTTPS 伺服器；HTTP 只支援同機數字 loopback 測試。
2. 在支援此功能的 Tako App，用**預計查看工作的那台裝置**登入 Den。注意：Tako 一般登入仍會依它原有的規則同步聊天及記憶，不是 Codeaw 配對的一部分。進入 Den → Codeaw 電腦，選擇配對，輸入方便辨認的名稱。
3. 預設只分享在線狀態和已註冊的 Personal Agent、Claude 或 Codex 類別。需要看進度時，額外勾選分享指定工作的狀態。即使勾選，也要在電腦逐筆選工作。**另一台登入同帳號的手機不能查看。**
4. 在執行 Bridge 的同一個 OS 帳號、同一份設定下執行 `codeaw-bridge den pair`。按提示輸入 Den 網址及手機上的一次性代碼（5 分鐘內有效）。不要把代碼貼進命令列、聊天、截圖或工單。Bridge 不需要也不接受 Tako 密碼或一般帳號 token。若使用原始碼建置，可在 `bridge/` 將 `codeaw-bridge` 換成 `node dist/index.js`。

## 選取、檢查、撤回

```text
codeaw-bridge den runs
codeaw-bridge den share <本機-run-uuid>
codeaw-bridge den status
codeaw-bridge den doctor
codeaw-bridge den unshare <本機-run-uuid>
codeaw-bridge den disconnect
```

- `runs` 透過原本的本機控制通道列出最近 50 筆。`share` 會先核對本機 Run，再分配隨機別名（每台最多 32 筆）。兩者都需要已啟動的 Bridge。配對不會自動選取既有或未來的工作。
- 在 Tako 查看清單，點一筆才請求建立／更新時間、嘗試次數與版本。`status` 顯示的 `tako://codeaw/<device>/runs/<alias>` 也可貼到該頁的連結按鈕。它只是索引，不是通行證；沒有註冊全系統 URI handler。不要將整份本機 `status` 輸出分享給別人，內含本機 Run ID 和配對資訊。
- `unshare` 先從本機選取移除，再要求 Den 撤回。若遠端未確認，最後一份資料**可能仍可見**；恢復 Bridge 連線後重送快照，或直接在 Tako 撤銷整台電腦。重新分享會產生不同的別名。
- `disconnect` 先在本機停發，再撤銷 Den 授權。離線時保留只供重試的停用記錄，連線恢復後重跑；也可從原 Tako 裝置撤銷。撤銷不等於取消工作，也不能收回已看過的資訊或歷史備份。授權到期（30 天）或想改範圍時，先 `disconnect` 再配對。不要只刪本機檔案當作撤銷。
- 設定檔旁的 `den-readonly/` 為私有配對資料。POSIX 要求目錄 0700、檔案 0600 且屬於目前使用者；Windows 使用目前帳號 DPAPI。不要提交、備份到公開位置或與工作目錄共用。這不是抵抗同帳號任意程式或管理者的沙箱。

## 可見範圍與故障行為

每次發送的是可替換的完整快照，不是原始事件流。Den 可見名稱、最近心跳、授權期限、代理類別；選取的工作只有別名、種類、狀態、版本、嘗試次數、時間與選用的「待批准／待回覆／額度暫停」類別。Den 管理者可讀其資料庫，並非端對端加密。**不送**聊天內容、輸出、標題、實際工作／會話 ID、權限請求內容、檔案、私人記憶、終端機或 provider 憑證。原本的 Den sync、雲端工作及 MCP 不參與這條路徑。

Bridge 正常每 30 秒發送一次；故障後退避重試，拒絕重新導向。90 秒未收到心跳顯示離線，**不改成失敗或取消**。Tako 僅在頁面開啟且 App 在前景時訂閱該裝置的喚醒事件，並每 45 秒重新核對。推播、背景監控和歷史通知補發都不在此版範圍。

本機 Run 記錄只知道工作是否完成，不能說明 Den 是否收到。`doctor` 的 `transport` 另列最近 16 次狀態、時間及筆數；只存在 Bridge 記憶體，重啟清空，不送遙測。`unreachable` 檢查 Den／連線，`revoked` 或 `expired` 重新配對，`invalid-local` 先檢查本機儲存與 Run 記錄，`conflict` 表示版本衝突，別還原舊授權檔來覆寫。`published` 表示 Den 確認，**不表示工作成功或手機已讀**。

本頁的唯讀配對不允許建立工作、批准、回覆、停止、分享檔案或記憶。需要從手機發起文字工作時，必須[另外授權](connected-commands.md)。不能把唯讀配對、session 的 auto-accept 或一般 Den 登入當作執行授權。

## 本機重現（只用合成測試資料）

在相鄰的 `codeaw/` 和 `tako/` checkout，使用相容的 Node、Dart 與兩端 lockfile。以下不需要現有帳號、雲端金鑰或實際 agent：

```sh
(cd tako/den && dart pub get --enforce-lockfile && dart analyze && dart test)
cd codeaw/bridge
npm ci
npm run typecheck
npm run build
npm test -- test/den.test.ts test/runs.test.ts --maxWorkers=1
node scripts/den-smoke.mjs ../../tako/den
```

smoke 在 127.0.0.1 啟動暫存 Den 和 Bridge，驗證配對、投影、讀取、重啟、撤回與撤銷，結束清除暫存目錄。若也已在 Tako 主目錄執行過 `flutter pub get --enforce-lockfile`，可加 `--viewer`，讓實際的 Tako DenClient 經 SSE 和 HTTP 核對授權摘要及明細。若環境禁止 Unix socket，可加 `--no-ipc`，這會用相同本機儲存層選取工作，**未驗到桌面 IPC**。也可用 `--den-bin=/absolute/path/to/tako_den` 指向該 checkout 以 `dart build cli` 產生的執行檔。
