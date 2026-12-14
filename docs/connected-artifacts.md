# Connected 3E-A：逐檔授權與隨需取回

本切片基於 Codeaw `0fbbcae`／Tako `8f18677` 與共用 grant 合約
`e51f637`／`560b599`。不是 Phase 3E 全部完成。既有唯讀配對不會自動升權。
不需命令權限或遠端 Run 建立功能。未配對、未啟用或舊版 Bridge 仍可正常使用本機 Run。

## 操作

1. Den 預設關閉。只在信任的 Den 上同時設定 `TAKO_CODEAW_READ_ONLY=true`
   和 `TAKO_CODEAW_ARTIFACTS=true`，使用 HTTPS。僅本機測試允許數字 loopback HTTP。
2. 依[唯讀指南](connected-mode.md)在 Tako 配對 Codeaw，允許分享選取的 Run。
   選「指定檔案分享 → 授權」。在配對電腦執行
   `codeaw-bridge den authorize artifacts:share` 後輸入代碼，不把代碼寫在命令列。
   在 Tako「檢查授權」並核對收件授權。授權最多一天，且不超過連線期限。
3. 選一筆已完成且有檔案卡的本機 Run。用 `codeaw-bridge den runs` 找到本機 ID，
   `codeaw-bridge den share <run-id>` 明確選擇該筆，等 Tako 看見完成狀態。
   此時沒有任何檔案外送。
4. Codeaw 的「執行詳情 → 分享產出到 Tako」點選一個檔案。
   對照 Den 位址、配對 ID、收件授權 ID、檔名、大小、期限與 SHA-256。
   確認才送中繼資料；逾 60 秒須重新選擇。只發送此內容版本，最多一小時。
5. 原配對的 Tako 裝置開啟「已分享的檔案」，點選才要求傳輸。
   Bridge 必須在線。手機驗證長度與 SHA-256 才提供文字或圖片預覽；
   其他格式僅手動儲存。另點「儲存到裝置」才開啟系統匯出介面。
6. 在 Codeaw 撤銷單一檔案，或在 Tako 撤銷整項授權。
   電腦也可 `codeaw-bridge den deauthorize artifacts:share`。
   若發布回執遺失，Bridge 會在重新連線或重啟後以原 ID、原期限及原中繼資料核對，
   不會自動傳檔。核對前不傳內容；撤銷則先在本機停送，再自動重試 DELETE。
   Den 對同一授權的撤銷 ID 永久保留墓碑，重放 PUT 不會復活分享。
   續傳前必須仍有相同接收者、授權、Run 和檔案版本。新版另檢查本機檔案身分
   和時間戳；舊記錄仍以原檔案卡、名稱、大小和 SHA-256 為準。
   不保證收回已送出的內容，離線撤回可能暫留中繼資料。取消分享 Run、
   到期及解除配對亦會阻止後續存取，不會取消 Run 或刪除來源檔。

## 資料邊界

- 獨立 `codsvc_` 憑證綁定原 Tako viewer、電腦與 `artifacts:share`。
  一般帳號的另一台裝置、唯讀、命令或任意相同使用者都沒有此收件權。
  對外只傳配對專屬 UUIDv4 Run 別名、固定分享 ID、顯示檔名、大小、摘要及期限；
  不傳本機路徑、Run 真實 ID、session、prompt 或授權 secret。
- 僅受信任的前景 ACP 用戶端有本機 RPC，沒有泛用檔案讀取或模型授權工具。
  `bridge/src/den/artifacts.ts` 以 session、Run、檔案卡索引回查工作區與讀取政策，
  核對同一版本後才傳送。檔案卡表示該 Run 展示過檔案，不保證檔案由模型原創。
  用戶必須自行核對內容與敏感資料；檔名過濾不能替代內容遮蔽。
- 僅限 1 B–8 MiB 的 txt、md、csv、pdf、png、jpg、jpeg、webp、docx、xlsx、pptx、
  zip。每個 grant 最多 16 筆有效分享、128 個 ID（含撤銷墓碑）。
  `den-readonly/artifacts` 是私有的本機狀態檔，不含檔案內容，沿用 POSIX 權限和 Windows DPAPI。
- Den 是**受信任中繼**，非端到端加密。管理者可讀檔名、摘要與傳輸內容，
  包含 EXIF；也能以伺服器身分要求已選擇分享的版本。摘要可檢驗傳輸一致性，
  無法抵禦同時竄改內容及摘要的惡意 Den。勿在不受信任的 Den 或敏感資料上啟用。
- 目前僅線上隨需中繼。服務重新啟動保留中繼資料，進行中的下載須由收件者重新點選；
  未實作 Den 持久 blob 儲存。既有 `/v1/blobs` 是整個帳號的權限，無法保證指定裝置、
  授權撤銷與到期清理，因此不沿用。沒有背景自動上傳、一般 sync、對話附件或 VM。

## 驗證紀錄

相鄰 checkout，安裝相應相依套件後：

```sh
cd codeaw/bridge
npm run typecheck
npm test -- test/den-artifacts.test.ts test/den.test.ts test/runs.test.ts --maxWorkers=1
npm run build
node --import tsx scripts/den-artifacts-smoke.ts ../../tako/den
node --import tsx scripts/den-artifacts-smoke.ts ../../tako/den --lose-ack
cd ../app
flutter test --no-pub test/run_artifacts_test.dart
```

- Linux：Bridge 型別、建置、39 個針對性測試通過；Codeaw 兩個 widget 測試通過。
  包含拒絕越界檔案、顯示確認、取消、授權逾期、版本改變、單次同意、回執遺失與重試撤銷。
- 跨庫 smoke：真實 loopback Den、Bridge、ACP、SQLite、Tako DenClient；
  以模擬 ACP agent 展示合成報告。先拒絕未加權配對、確認只發中繼資料，
  重啟兩端，再由 Tako 要求相同內容，驗證撤銷及 sync 未變。Den 20 個相關測試通過。
- 未使用實際模型、真機、正式端點或原生儲存對話框。Tako API 與驗證範圍見
  `tako/den/ARTIFACTS.md`。
