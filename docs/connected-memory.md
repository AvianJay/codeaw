# Connected 3E-B：選擇性共享記憶與稱呼

這是 [Connected rollout](connected-rollout.md) 的增量驗收，不代表其他階段已開放。
基線：Codeaw `590652c`、Tako `a5605de`；共用 grant 支援：
`1b457d6`、`b19fd80`。既有 v1 配對、檔案、命令、連接器、行動能力均不會自動取得此權限。

## 兩端操作

1. 僅在信任的 HTTPS Den 同時啟用 `TAKO_CODEAW_READ_ONLY=true` 與
   `TAKO_CODEAW_MEMORY=true`。預設關閉；測試才允許數字 loopback HTTP。
   在 Tako 配對 Codeaw，不必同意分享 Run。
2. 在原配對裝置點「選擇性記憶與偏好 → 授權」。電腦執行
   `codeaw-bridge den authorize memory:sync`，依提示輸入代碼，Tako 點「檢查授權」。
   用 `codeaw-bridge den status` 確認伺服端配對與授權 ID。授權隸屬這一次的
   viewer/電腦配對，最多 24 小時，不超過配對期限。
3. Codeaw 夥伴管理的記憶分頁與 Tako 配對卡都有「共享記憶與偏好」。
   可新增記憶摘要、偏好或單一使用者稱呼。也能主動挑選一筆已有的本機摘要，
   編輯為新的共享副本，核對 Den、電腦與授權 ID 後才送出。請先去除私密資訊。
   不會直接連結本機檔案；修改或刪除本機原件亦不會更動已分享的獨立副本。
4. 對方在「檢視」讀取純文字後，可「確認這一版」或移除。已連結的稱呼在兩端
   共享頁顯示個人化問候，不會把兩個助理變成同一個角色。每次修改後對方需要重審；
   未確認前不能從另一端直接改寫。移除會在兩端留下無內容的版本墓碑。
5. 開啟頁面時取得最新狀態，停留期間每 20 秒更新，也可手動重新整理。
   在另一端編輯時若發生版本衝突，以重新讀取結果為準，不靜默覆蓋或重播。
   沒有離線外送佇列。連線中斷、授權失效或 App 隱藏時清除畫面資料。
6. 在 Tako 撤銷此服務，或於配對電腦執行
   `codeaw-bridge den deauthorize memory:sync`。撤銷後不可再讀寫，
   服務 grant 被刪除時連同共享項目與版本紀錄清除。新 grant 不會繼承舊資料。
   無法抹除先前看過的文字、備份或其他副本。

## 保留的邊界

- 共享資料是獨立集合，並非本機記憶檔的雙向鏡像。Codeaw 本機挑選器只列
  `local_private` 條目的可見摘要，不列 session、核心檔案、草稿、來源與歷史。
  只有使用者親自挑選、審視並確認的新文字能送出；不傳記憶 ID、原文檔案、
  日誌或任何本機路徑。Tako 同樣不把 Connected 項目寫入帳號的一般同步。
- 沒有讓 agent 讀寫共享資料的新工具。即使兩端已確認也不自動注入提示詞、
  對話或工具，不變更本機原件、修訂、Persona、寵物、語音、模型與權限設定。
  這個切片提供使用者可管理的共享資料與稱呼，不是自動套用偏好到每個模型回合。
  在可驗證逐回合授權、撤銷、上下文隔離與供應商目的地前，不開啟自動外送。
- Den 使用既有 AES-256-GCM 金鑰加密共享內容欄位，綁定項目、作者與版本。
  **並非端到端加密**。管理者仍可解密及存取，讀取使用者的分享與接受狀態；
  不適合不信任的 Den、識別證件、敏感資料、密碼、指令或金鑰。
- 共用稱呼最多 40 個 UTF-16 單位，其餘 480。每授權最多 64 個 ID（含墓碑），
  每筆最多 32 個內容版本，另保留刪除動作；「來源與版本」只存作者、版本、
  時間及變更類別，不保留舊文字供遠端取回。

## 實作與重現

`bridge/src/den/shared-memory.ts` 只接受來自原本受信任前景 ACP 的
`_codeaw/sharedMemory/status|list|change|history`。狀態查詢只讀本機 grant，
不會自動向 Den 查詢內容。前端位於 `app/lib/ui/companion/shared_memory_tile.dart`
和 `shared_memory_page.dart`。對端 wire contract 見 `tako/den/MEMORY.md`。

相鄰 Codeaw、Tako checkout，安裝各自相依後依序執行：

```sh
cd codeaw/bridge
npm run typecheck
npm run build
npm test -- test/den-shared-memory.test.ts test/den.test.ts test/den-artifacts.test.ts --maxWorkers=1
node --import tsx scripts/den-memory-smoke.ts ../../tako/den
cd ../app
flutter test --no-pub test/shared_memory_test.dart
```

Linux 本機：Bridge 型別與建置通過，22 個針對性 Bridge 測試通過。
跨庫 loopback smoke 使用真實 Den、SQLite、Bridge、前景 ACP、Tako DenClient，
只使用一次性合成帳號與虛構資料。驗證單項送出、兩端重啟、Tako 審核及編輯、
過期寫入拒絕、使用者稱呼確認、刪除傳播、撤銷後拒絕、普通 sync 未變。
兩端 Flutter 測試使用模擬 transport。未使用真實模型、使用者記憶、實體裝置或正式服務。

以單工模式重跑 Flutter：Codeaw 5 項（共享記憶 3、檔案 2），Tako 15 項（共享記憶 3、既有 Connected 12）全數通過。兩側相關檔案靜態分析通過。
