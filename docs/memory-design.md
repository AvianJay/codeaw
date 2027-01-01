# 跨 Agent 記憶：設計與驗證

使用方式見 [memory.md](memory.md)。

## 架構

```mermaid
flowchart LR
  subgraph S[來源（唯讀）]
    N[各 Agent 的記憶與歷史]
    L[Codeaw 對話紀錄]
  end
  N --> P[providers/] --> I[Indexer]
  L --> I --> X[(index.sqlite\n可重建)]
  M[(memory.sqlite\n共享記憶、版本、權限、紀錄)] --> X
  X --> V[MemoryService]
  M <--> V
  Y[PolicyEngine] --- V
  V <--> T[每個對話的 MCP／夥伴工具]
  V <--> E[External MCP]
  V <--> A[App：_codeaw/memory/*]
  V <-->|peer RPC op memory v1| B[其他 Bridge]
  V --> R[Recall] --> G[送給 Agent 的訊息]
```

所有路徑都經過 `MemoryService`，並帶著 Bridge 建立的 `Actor`：

| Actor | 來源 | 可信的部分 |
| --- | --- | --- |
| `user` | 已配對裝置、External MCP 的裝置 token | 全部 |
| `agent` | 對話的 MCP token → 對話紀錄 | agent、對話、專案 |
| `peer` | 已驗證的 Subbridge 連線 | 只有 `bridgeId`；agent 和專案是對方的說法 |

由其他電腦開啟的對話（`peerOwner`）以 `peer` 身分判斷，避免借用本機 Agent 的權限。

## 決策

| 決策 | 原因 |
| --- | --- |
| 權威資料和索引分成兩個 SQLite | 索引損壞或改版直接重建，不影響記憶。索引遺失只需重讀來源 |
| contentless FTS5，CJK 用 bigram 斷詞 | 不需要額外的 tokenizer；中英混排可搜尋；Node 和 Bun 內建的 SQLite 都有 |
| BM25 之外以查詢詞涵蓋率、標題、時間、同專案重排 | 小型集合的 BM25 幾乎沒有鑑別力 |
| 從檔案位移續讀，首行簽章偵測改寫 | 只讀新增的部分；仍在成長的訊息下次從開頭重讀 |
| 每 12 ms 讓出 event loop | 建索引時 Bridge 仍要即時回應 |
| 專案以 git remote 識別 | worktree、clone 和不同電腦才能對上；本機路徑在其他電腦沒有意義 |
| Agent 刪除只能提議 | 誤刪或被注入的指示不應毀掉記憶 |
| 更新必須帶 `expectedRevision` | 兩個 Agent 同時修改時不會默默覆蓋，另一版留在待審核 |
| 跨 Bridge 只問一層 | 不會有迴圈或重複轉送，也不會替人轉達權限 |
| 分享範圍不代替逐台授權 | UI 顯示沒授權的電腦，任何模式下都不能查詢 |
| 合併分頁時向每台取得到該頁為止的全部筆數 | 只取一頁會漏掉結果；每頁的候選範圍固定，順序才不會變 |
| 授權綁定 enrollment generation | 解除後重新連結，舊授權不會復活 |
| 回憶放在使用者訊息之後的獨立區塊 | 不改寫使用者的話，重播時可以移除，也不會再被索引 |
| 交接資料由紀錄整理，不呼叫模型 | 沒有設定模型也能用，不花額度，不會捏造 |

## 威脅與對策

| 威脅 | 對策 |
| --- | --- |
| 記憶中的 prompt injection | 回傳前拆除 `system-reminder` 等標記，標明是資料而非指示；工具和權限不受記憶內容影響 |
| 記憶中毒 | 記錄作者、對話、版本；個人記憶與擴大分享對象先審核；其他電腦委派的對話不會自動產生記憶；可還原 |
| Agent 冒充 | 身分由 token 決定，工具沒有 agent、專案或作者參數 |
| 探測不存在與沒權限的差別 | 錯誤相同，並記錄 `denied`；重複檢查只提及呼叫者能讀的記憶 |
| 查詢內容本身洩漏私人專案 | 私人專案或對話不向其他電腦發出查詢，repo 名稱也不送出 |
| 從舊版本看到分享前的內容 | 每個舊版本依它當時的範圍判斷；不提供給其他電腦 |
| 超長或刻意構造的文字拖慢 Bridge | 遮蔽、標記移除與擷取規則的重複次數都有上限，測試涵蓋 20 萬字的輸入 |
| 憑證外洩 | 索引、儲存、跨 Bridge 回覆三處遮蔽；prompt、隱藏推理與工具輸出不進索引 |
| 權限資料庫損壞 | 關閉分享，不退回預設值 |

限制：遮蔽依已知格式；Codeaw 不限制 Agent 直接讀取檔案系統；對方電腦的使用者取得的內容無法收回，撤銷只能停止後續查詢並刪除 Codeaw 保存的副本。

## 需求對照

| 項目 | 狀態 | 位置 |
| --- | --- | --- |
| 原生記憶 adapter、來源管理 | 完成 | `bridge/src/memory/providers/` |
| 共享記憶、版本、衝突、去重、到期、審核 | 完成 | `store.ts` |
| 歷史搜尋、增量索引、重建 | 完成 | `index-db.ts`、`indexer.ts` |
| 選用語意搜尋 | 完成，未用實際模型測試品質 | `semantic.ts` |
| MCP、External MCP、夥伴工具 | 完成 | `tools.ts`、`mcp/`、`companion/tools.ts` |
| 回憶、交接、壓縮後恢復、經驗整理 | 完成 | `recall.ts`、`service.ts` |
| Memory Center 與聊天整合 | 完成 | `app/lib/ui/memory/` |
| 跨 Bridge 查詢、分享、副本 | 完成 | `service.ts`、`subbridge/network.ts` |

## 驗證

標示方式：**真實** 表示實際安裝的 Agent 或 Bridge；**整合** 表示真實 Bridge 搭配腳本化的 ACP agent 或依照原始格式建立的檔案。

| # | 項目 | 方式 | 結果 |
| --- | --- | --- | --- |
| 1 | Codex 讀取 Claude Code 的原生記憶 | **真實**：`scripts/memory-real-e2e.mts`，兩者實際安裝的 ACP adapter、本專案既有的記憶、唯讀 | 通過 |
| 2 | Claude Code 讀取 Codex 的原生記憶 | **真實**，同上 | 通過 |
| 3 | Hermes 與夥伴 | **整合**：Hermes 依 schema 35 原始碼建立 `state.db` 與記憶檔；夥伴是真實後端搭配腳本化的模型回應 | 通過；**未以實際安裝的 Hermes 驗證** |
| 4 | 搜尋其他 Agent 已結束的對話 | **真實** 與整合 | 通過 |
| 5 | 新 Agent 延續舊 Agent 的任務 | **真實**：Claude Code 開始、關閉；Codex 只收到「繼續 Claude 剛剛做的…」，補上測試並通過，保留了原決策 | 通過 |
| 6 | 並行讀寫共享記憶 | 整合（`memory-service.test.ts`） | 通過 |
| 7 | Memory Center 管理與追蹤 | 整合：RPC 由真實 Bridge 測試；畫面使用由真實 Bridge 錄下的回應 | 通過；**未在實體手機操作** |
| 8 | 兩台 Bridge 搜尋、讀取、分享 | 整合：同一台電腦上的兩個獨立 Bridge，實際 HTTP 與 peer 驗證 | 通過；**未跨實體電腦** |
| 9 | Main 離線 | 同上 | 通過 |
| 10 | 拒絕、撤銷、到期、跨專案隔離 | 整合 | 通過 |
| 11 | 索引損壞、來源刪除、重連、舊版 | 整合；舊版以未宣告 capability 的 Bridge 代表 | 通過 |
| 12 | 大量歷史 | `scripts/memory-bench.ts`，見下 | 通過 |
| 13 | 不受信任內容與敏感資料 | 整合，包含檢查資料庫檔案的位元組 | 通過 |
| 14 | 既有功能回歸 | 完整 bridge 與 app 測試 | 見 PR |

### 效能

Windows 11、Node 26，合成資料 3,000 個對話、300,000 則中英混合訊息、2,000 則共享記憶：

| 項目 | 結果 |
| --- | --- |
| 首次索引 | 59.0 秒（5,084 則／秒），CPU 約 45% 單核 |
| 索引大小／程序記憶體 | 108 MB／157 MB |
| 建索引時 event loop 延遲 | p99 25 ms，最大 79 ms |
| 無變更時的掃描 | 6.2 秒，背景分段執行 |
| 搜尋：罕見詞／常見詞／中文／限定專案（中位數） | 5／83／98／121 ms |
| 新訊息可被搜尋 | 12.2 ms |

重跑：`cd bridge && npx tsx scripts/memory-bench.ts 300000`。

打包用的 SQLite 由 `scripts/runtime-smoke.ts` 在 Bun 編譯後的執行檔驗證；Linux、macOS、Termux 由 CI 執行，未在實機操作。
