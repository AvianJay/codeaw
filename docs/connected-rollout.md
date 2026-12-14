# Connected mode 分批驗收紀錄

下方 v1 基線是**唯讀版本**，不是 Phase 3–4 全面開放。對照 Revised Architecture Proposal v2，第 18–22、25–27 節。以 Codeaw `4c69b10`、Tako/Den `b46a608` 為前置基線。

## 3E-A 增量驗收：需另行授權的檔案中繼

已完成[逐檔分享與取回](connected-artifacts.md)的線上切片，包含操作、權限、限制與測試命令。
下表「3E 資料」描述舊唯讀基線；新入口不改變其預設權限。指定 viewer 額外授權、
選擇已完成 Run、確認單檔版本才可分享。Den 持久 blob 快取與其餘 3E 能力不在此切片。

## 已有前置與實際使用的邊界

- Phase 0 的記憶／排程審核（`b6edba2`）及 Phase 1 的 SQLite Run、版本事件、預算、approval、operation 記錄（`0fd899e`、`0fe2f25`）已在基線。這並不證明所有背景執行、MCP 或檔案政策對**遠端** principal 都安全。
- Phase 2A–D 的工具目錄與受限操作、記憶範圍、工作與執行介面（`649b6fc`、`2442db2`、`548a6d7`、`95c687b`）可供本機使用。此次只讀取 agent registry 的註冊類別，以及 RunLedger 的特定 Run 快照。不把本機 provider、工作路徑或一般工具登錄成遠端能力。
- 舊的 ACP 配對和 Den 一般帳號 token 不互通。不加入共用 session，不連接偵測到的其他裝置，不要求常駐雲端運算。

## Phase 3

| 項目 | 可驗收 | 仍未提供／開放前必要條件 |
| --- | --- | --- |
| 3A 身分 | 預設關閉、單一 viewer、一次性碼、兩種明確範圍、限時、撤銷、版本、心跳、連線重新查權 | 短期 token 自動輪替、敏感操作的新鮮登入證明；Windows DPAPI 仍需實機驗收 |
| 3B 檢視 | 逐筆選取、別名、狀態及按需時間明細、前景通知去重、手動開啟連結、離線保留終態 | 不是文字成果摘要、逐工具時間軸或背景推播；不接管系統連結 |
| 3C 委派 | Den 隔離的 SQLite 投遞狀態機，合成授權測試重送、衝突、撤回、過期與撤銷。預設無授權，不存 payload，無正式呼叫者 | **沒有送出、接收或執行指令的通道**。必須另有發起者／目標裝置證明、受限 scope、可驗證的本機 admission 與 budget、把 idempotency key 和 Run 建立綁成同一筆交易，以及未知結果的對帳流程。Den 的 acknowledgement 不能證明電腦已執行 |
| 3D 介入 | 只分享需要注意的類別，本機 approval 比對 session、request、run、operation、kind、digest、期限、pending 及版本，只有第一個有效決策生效 | **不能從 Tako 批准或停止**。需 3C 安全通道、具時效的使用者證明、操作內容與決策綁定及 provider 可續接證明。未確認停止不顯示已取消 |
| 3E 資料 | 欄位白名單、防止一般 sync 收到資料、保留 local_private 記憶，唯讀憑證無 gateway、blob 或連接器權限 | 不傳 PDF、記憶或模型請求。工作檔案卡不是具備明確 recipient、digest、期限、撤銷及配額的 artifact。記憶只有 `local_private`／`session`，缺跨端共享身分、revision 衝突及 tombstone/undo 規則。gateway 與 MCP 仍須逐服務授權 |

**開放寫入不能只改 feature flag。** 需要實作及獨立驗收上列真正的安全條件，不得將本機 auto-accept 視為遠端同意。測試與使用步驟見[唯讀操作指南](connected-mode.md)。

## Phase 4：逐項判斷，不整批啟用

| 候選 | 本次判斷 |
| --- | --- |
| 進階追蹤 | 本機成功的 Run 在 Den 停機期間仍為 completed，僅看 Run history 無法分辨未送達和已送達。只補 `den doctor` 的 16 筆本機傳輸紀錄（時間、結果、筆數），不收集內容、不外送 trace。以停機／重啟 smoke 與容量測試驗收 |
| Hybrid Den orchestration | 尚無唯讀／後續 Connected 路徑不能滿足的明確需求 |
| Den 排程監控 | 沒有明確要求在電腦長期離線時由 Den 代跑的工作 |
| 輕量雲端研究 | 尚未驗證跨端 gateway 授權、成本上限及資料政策 |
| 專用瀏覽器自動化 | 未證實既有 MCP／瀏覽器支援無法滿足特定工作 |
| 進階本機沙箱 | 未證實需大批無人值守執行，亦未驗證隔離能力 |
| 容器整合 | 沒有指定目標環境或安裝支援證據 |
| 專門 worker | 無通用工具成本或品質瓶頸的量測 |
| 多重人格 | 多個持久身分需求未確認 |
| 向量／混合搜尋 | 尚無既有搜尋不足的基準測試結果 |
| 物件儲存 | 尚無 Den blob 尺寸成為實際瓶頸的證據 |
| 進階自動審核 | 尚未做有限風險分類及安全評估，不能代替人批准 |

沒有部署、背景追蹤服務或跨裝置副作用。
