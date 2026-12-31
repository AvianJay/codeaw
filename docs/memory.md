# 跨 Agent 記憶

讓 Claude Code、Codex、Hermes、夥伴等 Agent 能找到、讀取和接手彼此的記憶與過去的對話。資料留在各自的電腦，不需要雲端、付費 API 或向量資料庫。

![搜尋、記憶內容、過去的對話、待審核](images/memory-center.png)

## 使用

不需要設定。電腦上的 Codeaw 更新後會在背景建立索引，Agent 會自動得到五個工具（`memory_search`、`memory_read`、`memory_write`、`memory_handoff`、`memory_sources`）。直接用平常的說法：

- 「繼續 Claude 剛剛做的那個 YABus iOS 推播」：Codeaw 找到那個對話，把目標、進度、決策、試過的失敗、分支和檔案交給目前的 Agent。
- 「之前 Hermes 有沒有遇過這個問題？」：搜尋 Hermes 的記憶和歷史對話，包含已關閉或封存的。
- 「把這個決定記下來」：存成共享記憶，其他 Agent 之後都看得到。

App 的「設定 → 記憶中心」可以搜尋、瀏覽、編輯、還原版本、處理重複和衝突，並審核 Agent 的建議。

聊天中：

- 選取訊息文字，工具列有「存成記憶」和「搜尋相關記憶」。
- 「＋ → 附加記憶」把指定的記憶或舊對話交給 Agent，只限下一則訊息。
- 「⋮ → 交給其他 Agent 接手」在同一個資料夾開新對話並附上交接資料。訊息只會先填好，由你送出。
- 回覆下方的「參考了 N 項記憶」列出用了什麼，點進去可以開啟原對話。

## 誰能看到什麼

在「記憶中心 → 管理 → 分享範圍與權限」設定。預設是「同專案共享」。

| 範圍 | 效果 |
| --- | --- |
| 各自獨立 | 每個 Agent 只看得到自己的內容，以及明確分享的記憶 |
| **同專案共享** | 同一個 repo（含 worktree、其他 clone）的 Agent 互相看得到。沒有專案的對話不共享 |
| 指定的 Agent | 選定的 Agent 可以跨專案互查 |
| 信任的電腦 | 同專案共享，加上你授權的電腦可以查詢這台 |
| 全部共享 | 這台電腦的所有 Agent、所有專案互相看得到 |

另外可以把過去的對話限制為「只有摘要」（標題、最後狀態、檔案、分支和交接筆記）或不分享、隱藏特定來源、專案或對話，以及給特定 Agent 一次性、限時或永久的例外。設為私人的專案和對話優先於任何例外。計次的例外只供 Agent 主動查詢，自動回憶不會使用。撤銷立即生效。

寫入預設是「一般直接存」：專案內的記憶直接存；關於你的個人偏好、給所有專案的內容，以及會讓更多 Agent、專案或電腦看到的（包含修改已經這樣分享的記憶）先審核。**Agent 的刪除一律要你同意**，刪掉的在垃圾桶，可以還原。

判斷由電腦上的 Codeaw 執行。身分來自該對話的 token 和紀錄，Agent 自稱是誰、在哪個專案都不採計。搜尋結果、數量、預覽和錯誤訊息都套用相同權限。每次讀取、寫入和被拒絕的要求都有存取紀錄。

> **這不是檔案系統的隔離。** 這些設定只管透過 Codeaw 的查詢。如果 Agent 本身能讀取整台電腦的檔案，它仍可能直接打開其他 Agent 的檔案。要完全隔離，請使用該 Agent 的 sandbox 或不同的系統帳號。

Agent 讀到的內容會進入它的 context，也就是會送到它使用的模型服務。

## 多台電腦

沿用 [Subbridge](subbridge.md) 的連結。連結不等於分享：在被查詢的那台電腦開啟「管理 → 其他電腦 → 允許…查詢這台電腦」，並把範圍設為「信任的電腦」或「全部共享」。

- **即時查詢**：可選記憶、對話（無／摘要／全文）、相同 repo／全部／指定專案、期限。
- **傳送一則記憶**：對方預設先審核。
- **保存副本**（選用）：只同步共享記憶，不同步對話或 Agent 自己的記憶。對方離線時仍可用；撤銷後會在下次同步時刪除。解除連結會立即刪除。
- 其中一台離線或沒有回應時，照常顯示其他結果並標出缺了哪一台。主要電腦離線不影響各台自己的功能。
- 查詢只問一層，收到的要求不會再轉給第三台；從一台電腦取得的記憶也不會再給另一台，除非你指名分享給它。
- 其他電腦在這裡開啟的對話，以那台電腦的權限查詢，不會自動回憶，也不會留下經驗。

![分享範圍、其他電腦、自動回憶、這次用到的記憶](images/memory-settings.png)

## 各 Agent 的支援程度

原生記憶一律唯讀，Agent 沒在執行也讀得到。

| Agent | 原生記憶 | 歷史對話 | 不讀取 |
| --- | --- | --- | --- |
| Claude Code | `projects/*/memory/*.md`、`agent-memory`、`autoMemoryDirectory` | `projects/*/*.jsonl` | CLAUDE.md、rules |
| Codex | `memories/MEMORY.md`（依專案分段）、`memory_summary.md`、`rollout_summaries`、`extensions/ad_hoc/notes` | `sessions`、`archived_sessions`（含 zstd） | AGENTS.md、`raw_memories.md` |
| Hermes Agent | `memories/MEMORY.md`、`USER.md`，含 profiles | `state.db` | SOUL.md、skills、外部記憶外掛 |
| 夥伴 | 既有的夥伴記憶 | Codeaw 紀錄 | 限定單一對話的記憶 |
| Oh My Pi | `local` 後端 | 有 | mnemopi 與託管後端 |
| Antigravity | knowledge（若有） | CLI 對話 | GEMINI.md |
| Gemini CLI | 專案私人記憶 | 有 | GEMINI.md |
| Kimi Code、DeepSeek Harness | 沒有原生記憶 | 有 | |
| Qwen Code、Grok Build | Markdown 記憶 | 只有在 Codeaw 裡的對話 | |
| 其他 | 可加入自訂 Markdown 資料夾或檔案 | 只有在 Codeaw 裡的對話 | |

所有來源都不索引隱藏推理、system prompt、工具輸出的內容；常見格式的憑證在寫入索引和共享記憶前遮蔽。遮蔽依格式判斷，無法認出每一種密碼。

## 自動回憶

預設在新對話開始，以及你提到之前的工作或其他 Agent 時附上少量記憶（上限約 900／500 tokens）。內容和你的訊息分開，標明是參考資料而非指示，同一項在一個對話只給一次。context 壓縮後會交還這個對話的目標與進度。可以改成每則訊息、只在開始或關閉，也能排除個別 Agent。

每回合結束會記下交接資料，不使用模型。「整理可重用的經驗」預設關閉，開啟後使用夥伴的 `utilityModel` 和每日額度。

## 索引與備份

- 索引在 `<資料目錄>/memory/index.sqlite`，隨時可以重建，預設上限 1 GB，超過時先捨棄最舊的對話。
- 共享記憶、版本、權限和紀錄在 `memory.sqlite`，每天備份到 `memory/backups`，保留 7 份。資料庫損壞時保留原檔並還原最新備份；沒有備份時權限改為「各自獨立」。
- 語意搜尋是選用功能，預設連到本機的 Ollama（`bge-m3`）。要用這台電腦以外的服務必須另外同意。

```yaml
memory:
  enabled: true   # false：完全不啟用
  native: true    # false：不讀取各 Agent 自己的檔案，只用 Codeaw 裡的資料
```

其他設定都在記憶中心。

## 更新與相容

- 不需要遷移，不更動夥伴原有的記憶、對話紀錄或各 Agent 的檔案。停用或降版後，只有 `memory/` 資料夾不再使用。
- 舊版 App 不會顯示記憶中心，其他功能不變。新版 App 連到舊版電腦時會提示更新。
- 舊版 Subbridge 不會被查詢，在清單中顯示為不支援。

設計與驗證紀錄見 [memory-design.md](memory-design.md)，RPC 見 [protocol.md](protocol.md#memory)。
