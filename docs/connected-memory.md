# Connected 3E-B：選擇性共享記憶與稱呼

這是 [Connected rollout](connected-rollout.md) 的增量驗收，不代表其他階段已開放。
審查修正基線：Codeaw `32ecd5d`、Tako `424cf4f`。先備份 Den 資料庫和原本密鑰，再升級 Den 至含 schema v8 的版本；已被舊版清除的記憶無法復原。既有 v1 配對、檔案、命令、連接器、行動能力均不會自動取得此權限。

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
   但同一配對重新授權會讀到原集合、兩端確認狀態、歷史與墓碑。配對過期或被撤銷後，
   Den 保留已解除連結的加密集合，不交給新配對。
7. 原 Tako 登入裝置有有效的記憶服務授權時，到「共享記憶與偏好 → 管理長期共享集合」。
   「解除連結」會撤銷當次授權；重授權後可永久刪除已解連的集合，或在尚無
   共享項目的目標配對中選「重新連結」。核對原配對、整個集合及新電腦後確認。
   重新連結也會撤銷當次授權，需再次授權才能讀取，內容需重新確認，不會覆蓋目標集合。
   只有原本的 Tako 登入裝置能管理。換機或登出前請先處理；遺失後沒有同帳戶
   裝置自助接管功能。已移除原裝置可請 Den 管理員依 `den/MEMORY.md` 指引離線清除。
   沒有方法撤回先前已被讀取的文字、供應商留存資料或備份。

## 僅一次的助理上下文

兩端在已確認的摘要或偏好上點「用這版問助理」，查看內容、模型和供應商，
填入問題後點「僅這一次送出」。使用目前的 Codeaw Companion 模型或 Tako
選定的文字模型，可能計費。限前景、單筆、單回合，不是永久加入所有對話。
送出前重查授權、版本、連結和內容，變更即拒絕；收到結果後再次核對，不顯示失效結果。
供應商收到問題和該筆文字，可能保留；不自動重試。不給工具、檔案、角色設定、
既有對話或本機記憶。共用稱呼只供問候。未設定模型、金鑰或無安全端點時不會送出。

## 保留的邊界

- 共享資料是獨立集合，並非本機記憶檔的雙向鏡像。Codeaw 本機挑選器只列
  `local_private` 條目的可見摘要，不列 session、核心檔案、草稿、來源與歷史。
  只有使用者親自挑選、審視並確認的新文字能送出；不傳記憶 ID、原文檔案、
  日誌或任何本機路徑。Tako 同樣不把 Connected 項目寫入帳號的一般同步。
- 沒有讓 agent 讀寫共享資料的新工具。即使兩端已確認也不自動注入提示詞、
  對話或工具，不變更本機原件、修訂、Persona、寵物、語音、模型與權限設定。
- Den 使用既有 AES-256-GCM 金鑰加密共享內容欄位，綁定項目、作者與版本。
  **並非端到端加密**。管理者仍可解密及存取，讀取使用者的分享與接受狀態；
  不適合不信任的 Den、識別證件、敏感資料、密碼、指令或金鑰。
- 共用稱呼最多 40 個 UTF-16 單位，其餘 480。每集合最多 64 個 ID（含墓碑），
  每筆最多 32 個內容版本，另保留刪除動作；「來源與版本」只存作者、版本、
  時間及變更類別，不保留舊文字供遠端取回。

## 實作與重現

`bridge/src/den/shared-memory.ts` 只接受來自原本受信任前景 ACP 的
`_codeaw/sharedMemory/status|list|change|history|prepareQuestion|ask`。狀態查詢只讀本機 grant，
不會自動向 Den 查詢內容。`shared-question.ts` 以單次、兩分鐘內有效的連線限定票證綁定模型、授權與所選項目，內容作為不受信任資料傳入。前端位於 `app/lib/ui/companion/shared_memory_tile.dart`
和 `shared_memory_page.dart`。對端 wire contract 見 `tako/den/MEMORY.md`。

相鄰 Codeaw、Tako checkout，安裝各自相依後依序執行：

```sh
cd codeaw/bridge
npm run typecheck
npm run build
npm test -- test/den-shared-memory.test.ts test/den.test.ts --maxWorkers=1
node --import tsx scripts/den-memory-smoke.ts ../../tako/den
cd ../app
flutter test --no-pub test/shared_memory_test.dart
```

本次 Linux 驗證：Bridge 型別檢查與建置、16 項 Bridge 測試、5 項 Codeaw Flutter、
14 項 Tako Flutter，以及 20 項 Den 測試通過。跨庫 smoke 使用真實 loopback Den、
SQLite、Bridge、前景 ACP、Tako DenClient 和一次性合成帳號；涵蓋重啟、確認、編輯、
過期重放、刪除、重授權及版本保留、未確認或重播的模型請求拒絕。模型回應使用
模擬 transport；Flutter 測試也使用模擬後端。沒有呼叫正式供應商、操作實體裝置或部署。
