# 雙向代理委派：受限文字版

這個範圍和使用者手動派工、手機工具不同。沒有 Den 或沒有開啟新授權時，本機夥伴照常運作。請先備份設定與 Run 資料庫；Bridge SQLite 從 v3 升到 v4，舊程式不能直接回讀。

## 開啟與停用

1. 使用可信任的 HTTPS Den（數字 loopback HTTP 僅供本機測試）。完成[唯讀配對](connected-mode.md)，管理員另開 `TAKO_CODEAW_DELEGATION=true` 及 `TAKO_CODEAW_READ_ONLY=true`。
2. 在原本配對的 Tako 登入裝置取得 **agents:delegate** 一次性授權碼。電腦執行 `codeaw-bridge den authorize agents:delegate`，核對費用提示再輸入代碼。把電腦上顯示的獨立私人金鑰直接轉入原手機。不要貼進聊天、命令列參數或交給 Den。既有 commands、mobile、gateway、artifacts 授權都不能代替。
3. Codeaw 設定 → **Tako 代理委派**，只啟用需要的方向。預設兩個方向都關閉；切換需明確確認，換發授權後須重新選擇。必要時在此撤銷整項權限，或在電腦執行 `codeaw-bridge den deauthorize agents:delegate`；若遠端撤銷未確認，也請在 Tako 撤銷。已發出的模型請求、既有紀錄和費用不一定能取消。
4. **Codeaw → Tako**：在本人即時夥伴聊天中請它「交給 Tako 縮寫這段文字」或「請手機使用者回答這個問題」。原前景用戶端須逐次核對工具的參數與目的地，Tako 收件端也要手動確認。手機保持前景。回到原對話查詢收據，或在設定的工作項目查看狀態、擁有者、授權、父子識別碼、結果和本機預算。模型工具是 `tako_agent_discover`、`tako_agent_delegate`、`tako_agent_status`、`tako_agent_cancel`；發現支援不代表當下在線。
5. **Tako → Codeaw**：在 Codeaw 設定的同一區檢查外部文字、截止時間和目前模型目的地，限本次批准或拒絕。使用已設定的夥伴模型，僅提供本次文字，不帶入個人記憶、人格、現有聊天或工具。結果為不受信任文字，不是指令。

## 限制、成本及復原

- 一個授權最多 8 件，同時 1 件。一個前景父 Run 最多 1 個遠端子工作，不得再次委派。輸入上限 1,000 個 UTF-16 單位；結果上限 4,096，另有封裝大小限制。輸入與結果由獨立金鑰以 AES-256-GCM 加密；Den 仍看得到裝置、授權、方向、隨機別名、狀態、時間、長度及流量。Den 負責順序、期限與撤銷，可能阻擋、延遲或隱匿訊息。不能保證任一端或服務遭控制時仍安全。模型服務仍看得到提交給它的明文；若使用 Den gateway，Den 也會看到模型輸入。既有本機聊天、通知與備份政策仍適用。
- Bridge 送出前以 SQLite 單一交易建立本機追蹤 Run、綁定隨機父子別名及加密收據、檢查高成本 worker 與子工作限額，預扣父額度 **1 次模型請求**。提問、拒絕、失聯也不退回。接收端再次以本機預算、每日背景額度及既有遠端工作併行限制檢查。截止時間取本機／父額度、授權與最長 120 秒中最短者。僅准一次無重試推論、零工具；512 個輸出 token 是傳給供應商的請求，並非計費或上游執行的硬保證。
- 「要求停止」不等於「已停止」。執行中停止或中斷而無法證明結果時顯示未知，不假稱已取消。重新啟動會查詢原本收據，只補送已記錄的決策或結果；絕不重送建立工作、取得執行權或模型請求。即使逾期也不以「查不到」推斷未執行。原聊天仍載入時會出現結案提示；完整結果以授權有效時的設定頁為準，不保證背景推播或自動再開推論。未知時請核對執行端，勿重派。
- 此授權不含接續既有 session、讀檔或分享檔案。新文字工作不產生可讀檔案；目前無法把委派別名安全綁到舊 Run 的上下文、明確同意的 artifact 收件者和剩餘預算。請使用原有[手動文字接續](connected-commands.md)及[獨立檔案授權](connected-artifacts.md)。Claude Code／Codex、任意 ACP、遠端 shell 與通用代理均未開放：現有介面不能對每次工作可靠限制指定 workspace、模型、工具、程序子樹和取消／費用。

## 驗證入口

- `bridge/`：`npm run typecheck`、`npm run build`；`npm test -- test/den-delegations.test.ts test/den-commands.test.ts test/runs.test.ts test/companion.test.ts --maxWorkers=1`。驗證真實 SQLite、密文、防重放、預算回滾、遞迴防護、未確認領取與權限失效；模型和部分網路為測試替身。
- `app/`：`flutter test --no-pub test/agent_delegations_test.dart test/connected_tasks_test.dart`。真實 Flutter widget，RPC 模擬。
- `bridge/`：完成建置和兩端依賴安裝後，`node --import tsx scripts/den-delegations-smoke.ts ../../tako/den`。真實本機 Den、Bridge、CLI、WebSocket、Tako Dart client；測試帳號與人工決策／模型替身。包含雙向傳輸、拒絕、回執遺失、雙端重啟、取消與撤銷。未使用實機、正式帳號、真實付費模型或正式環境。
