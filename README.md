# codeaw

在手機上透過 Tailscale 使用電腦上的 **Claude Code / Codex / Kimi / Hermes Agent / Oh My Pi / DeepSeek Harness / Google Antigravity**（或任何 ACP agent）。

- 電腦上跑 **bridge**（Node/TypeScript）：用 [ACP](https://agentclientprotocol.com) 或 AGY 官方 NDJSON 串流驅動本機 agent，**直接沿用你本機的設定**。用 `~/.claude/settings.json` 或 `~/.codex/config.toml` 設定的自訂 API 照樣能用，不需要 claude.ai／ChatGPT 帳號登入。
- 手機上用 **App**（Flutter，Android／iOS），或在手機、電腦上開啟 **Web**：串流顯示對話、工具呼叫、diff 與終端輸出，可以批准或拒絕權限、切換模式、模型與推理強度，也能附加圖片、用 `@` 提及專案檔案、瀏覽專案檔案、看 git diff。
- **[Subbridge](docs/subbridge.md)**（選用）：從設定透過 SSH 安裝、維護獨立的 Linux Bridge。核對指紋並選擇雙向授權後，從[所有電腦](docs/subbridge-inbox.md)直接開啟對話、待核准項目、背景工作與終端機。可設定[跨電腦委派授權與預算](docs/subbridge-mcp.md)，Linux 亦可啟用 [tmux 常駐終端機](docs/subbridge-terminals.md)。管理電腦離線不影響已授權的直接連線。
  - 使用 Tailscale 原生連線請先更新 Bridge，再用新版 QR code 配對。App 會驗證 Bridge 並使用憑證鎖定的 TLS 連線，不再僅憑 IP 或網域判斷安全性。若只開放單一連接埠，請使用 HTTPS。
  - [代理專用遠端終端機](docs/subbridge-agent-terminal.md)：在目標電腦單向授權後，來源對話的 Agent 可以直接操作目標電腦的獨立終端機，不需要再啟動另一個 Agent。每次輸入都須確認，不能接管手機的分頁。
- **[在 Tako 唯讀查看工作](docs/connected-mode.md)**（選用）：只分享在線狀態與逐筆指定的 Run 進度，不上傳對話、檔案或記憶，不開放遠端操作。需支援此功能且已啟用的 Den 和 Tako App。
- **斷線不中斷**：手機斷線或 App 被關掉時，agent 照樣工作，權限請求會等你回來。重新連上後只補傳漏掉的部分；同一個對話可以同時開在多台裝置上。
- **取消待送訊息**：訊息旁的「取消待送訊息」可移除排隊中或送達待確認的單則訊息，不會停止正在執行的 AI 回合或其他排隊訊息。需連上已更新的 bridge；若訊息已開始處理，會保留它並告知無法取消待送。重開 bridge 後遺留的排隊訊息會標記已取消，不會偷偷重新傳送。
- **編輯已送出的訊息**：已開始處理的訊息下方有「編輯」按鈕。修改後，agent 會從那則訊息重新回答，之後的內容不會帶入。編輯時可以選擇「另開分支」（建立新聊天，原聊天保留）或「取代原對話」（原聊天從 Codeaw 移除，但 agent 自己的歷史檔仍留在電腦上），App 會記住上次的選擇。原訊息的圖片與檔案提及會一起帶入，也可以移除或另外附加。限制：
  - 從中間的訊息編輯：只支援 Claude Code（`claude-agent-acp` 0.71 以上）和 Codex（`codex-acp` 1.8 以上）。
  - 其他 agent（Kimi、Hermes、Oh My Pi、DeepSeek Harness、Antigravity 等）只能編輯第一則訊息。
  - 不支援：Codex 桌面同步的聊天、插入回合中的訊息、尚未開始處理的訊息；執行中的聊天要先停止。
  - **只會分岔對話，電腦上的檔案變更不會還原。**
  - Claude 分岔出的聊天標題會加上「(fork)」。
  - App 與 bridge 都需要更新。
- **歷史快取與省流量**：重開 App 先還原已保存的聊天與清單，再同步新訊息；完整重同步期間保留畫面。長對話先載入最新一段，往上捲動時再補較早的訊息；離線很久後重連也只補最新一段。聊天連線支援 WebSocket 壓縮，Web 版靜態檔使用 gzip，未變更時回 304。歷史工具資料超過 4 KiB 時先顯示標題與狀態，點開再讀取完整輸入、輸出與 diff；大型歷史 diff 不會自動下載。設定中的「節省數據」改用更小的分段，歷史工具資料超過 2 KiB 就延後讀取，圖片點擊後才下載。本機每台電腦最多保存 32 份快照、128 MiB，設定中可清除；圖片與檔案參照保留，讀取原始內容仍需連上 bridge。展開工具／圖片與往上載入較早訊息會使用額外流量。
- **無專案聊天**：「新對話 → 無專案聊天」可直接選 agent 開始，不需要設定或挑選專案。每個聊天使用 bridge 資料目錄下獨立的 `chats/<uuid>/`，附件與產生的檔案保存在那裡，重開 App 或 bridge 後可接續；檔案與終端機仍可使用。這只是工作資料夾，不會限制 agent 的電腦權限。刪除對話紀錄不會刪除其中的檔案，需要時可在電腦上自行清除。App 與 bridge 都需更新到支援此功能的版本。
- **接續電腦上既有的對話**：你在終端機開過的 Claude Code／Codex session 都會出現在 App 的清單裡。
- **Windows Codex 桌面同步**：載入桌面 app 持有的 Codex 對話時，bridge 會附加到桌面 owner，雙向同步訊息、工具進度與回合狀態；手機也能插話、停止、批准操作及回覆一般問題。
- **問題選項／自訂回答**：Codex 桌面的非同步問題會在手機顯示「回答」表單，可點選建議或填入自訂文字，多題一併送出。第一個建議可預選，仍需按「送出」才會回覆；模型工作繼續執行，回答會插入原回合，回合已結束時則接續同一聊天。重連後保留最新回合尚未回答的問題；開始新回合後舊題失效，已回答、取消或失敗回合的問題不再重開。
- **Claude Code Workflow**：Workflow 卡片顯示名稱、說明、各階段進度，以及每個 agent 的狀態、任務與回傳值；回合結束後，背景執行的 workflow 仍會持續更新，完成後可展開結果、logs 與腳本，也會列在子代理面板。進度來自 bridge 讀取 Claude Code 在電腦上的 workflow 紀錄，App 與 bridge 都需更新；在終端機執行、事後才載入的對話沒有 agent 進度，只依完成通知顯示最後狀態。還有 workflow 在背景執行的對話不會因閒置而被關閉。
- **agent 主動在 App 呈現內容**：bridge 會把自己的 `codeaw` 工具交給 agent，並告訴它「你正透過 codeaw 被使用，使用者通常在手機上、看不到電腦畫面」。agent 可以把電腦上的圖片與檔案直接放進聊天（圖片內嵌預覽，其他檔案可點開、下載、分享）、在輸入框上方提供可點的快速回覆、在回合進行中通知你的裝置。不需要改任何 agent 設定，也可以加上自己的提示詞；詳見[讓 agent 使用 codeaw](#讓-agent-使用-codeaw工具與提示詞)。App 與 bridge 都需更新。
- **互動終端機**：從首頁、對話或檔案頁的終端機按鈕，在電腦上的工作目錄操作 shell。支援彩色輸出、中文輸入、貼上、Ctrl+C、Tab 與方向鍵；可在同一目錄新增多個獨立分頁，每個配對裝置最多八個。離開畫面、關閉瀏覽器或斷線不會停止 shell，重新開啟會恢復分頁與近期輸出；手動關閉或 bridge 停止時才結束。網頁版內附等寬字型，讓 Edge 等瀏覽器的字距一致。
- **[跨 Agent 記憶](docs/memory.md)**：Claude Code、Codex、Hermes、夥伴等 Agent 可以搜尋彼此的記憶與過去的對話，接手沒做完的工作。預設只在同一個專案內共享，資料留在你的電腦；在「設定 → 記憶中心」搜尋、管理、審核和調整權限，也能授權其他電腦查詢。App 與 bridge 都需更新。
- **夥伴（喵喵）**：住在電腦 bridge 裡的個人 AI 夥伴，類似 ChatGPT Dots、Devin Bot、Grok Bot。首頁置頂的卡片打開它自己的畫面（可用 Codex 寵物當動態頭像）。它能執行指令、讀寫檔案、選擇性載入 Claude Code 的 MCP 伺服器（例如 winuse 操作電腦、pinky 操作手機），把寫程式的工作交給 Claude Code／Codex 並追蹤進度；可以提議記憶和提醒供你審核，並提供每日簡報與例行關心，模型可在聊天中切換。詳見[夥伴](#夥伴喵喵)。App 與 bridge 都需更新。
- **長按「＋」選最近的照片**：Android／iOS 在輸入框長按「＋」，上方會出現最近的照片，點一下附加、再點一下取消；網頁與電腦版改開相簿選擇器。
- **遠端桌面**：Android／iOS／Web 可查看及操作 Windows 桌面、輸入中文與切換螢幕，提供一般、高流暢、低流量與極省流量四種模式。電腦端啟用後沿用現有配對；可選安裝進階服務，支援登入前連線、解鎖與 UAC。詳見 [遠端桌面設定與模式](docs/remote-desktop.md)。

```
Android App ══ WebSocket（ACP + codeaw 擴充）══▶ bridge（電腦）══ stdio / ACP 或 NDJSON ══▶ claude-agent-acp / codex-acp / kimi acp / hermes acp / omp acp / dsh --profile acp / agy
      ▲              經 Tailscale                     │
      └──────── ntfy 推播（沒有任何裝置連著時）◀──────┘
```

技術細節見 [docs/protocol.md](docs/protocol.md)。

## 1. 電腦端（bridge）

**Android 同機使用（Termux ARM64 實驗版）**：使用原生 Termux Node.js，不需要 root、PRoot 或 Tailscale。此版本只監聽 `127.0.0.1`，支援夥伴、專案檔案、Git 與互動式 Bash 終端機。配對後點「終端機」即可開啟分頁；手動輸入的指令直接以 Termux 權限執行，不經夥伴審批。斷線可重接，Bridge 重啟後不保留分頁。請使用獨立的 `install-termux.sh`，不要使用下方的 Linux 安裝器。詳見 [Termux 安裝、更新、回滾與配對](docs/termux-plan.md)。

已取得 Termux 離線包時，在解壓後含 `SHA256SUMS` 的目錄執行：

```sh
pkg install nodejs-lts git tar coreutils
sh install-termux.sh --from-dir .
codeaw-bridge start
```

如果手機已有手動安裝的 `codeaw-bridge`，安裝器不會覆蓋它。要並存，請加 `--bin-dir "$HOME/.local/bin"`，之後用 `~/.local/bin/codeaw-bridge start` 啟動。兩個版本預設共用 `~/.codeaw`，請勿同時啟動。

需求：[Tailscale](https://tailscale.com/download)，以及要用的 agent 的 ACP adapter。下列 npm 安裝方式與從原始碼執行 bridge 需要 Node ≥ 22.12（22.12 版需設定 `NODE_OPTIONS=--experimental-sqlite`，建議使用 22.13 以上）；預先編譯的 bridge 安裝包內含 runtime：

```powershell
npm i -g @agentclientprotocol/claude-agent-acp    # Claude Code
npm i -g @agentclientprotocol/codex-acp           # Codex
npm i -g @deepseek-ai/dsh                        # DeepSeek Harness（原生 ACP）
# Kimi Code 自帶 `kimi acp`
# Hermes Agent 使用 `hermes acp`，安裝方式見下方
# Oh My Pi 自帶 `omp acp`，安裝方式見下方
# Antigravity 使用官方 agy CLI，安裝方式見下方；亦保留獨立 ACP server 相容性
```

安裝 bridge：

Linux／macOS 一行安裝（預設 nightly）：

```sh
curl -fsSL https://raw.githubusercontent.com/AvianJay/codeaw/master/install.sh | sh
```

安裝器自動選擇 x64／ARM64 與 glibc／musl，下載後驗證 `SHA256SUMS`，將執行檔與 `web/` 安裝到 `${XDG_DATA_HOME:-~/.local/share}/codeaw-bridge`，並在 `~/.local/bin/codeaw-bridge` 建立指令連結。不需 sudo、Node 或 Bun；需要 `curl`、`tar`、`sha256sum` 與一般 Linux 命令列工具。若 `~/.local/bin` 尚未加入 PATH，依安裝完成時的提示設定，再執行 `codeaw-bridge start`，首次啟動會建立設定並顯示配對 QR code。Tailscale 與 ACP agents 仍需另外安裝。

macOS 會選擇 Intel／Apple Silicon 套件並使用內建 `shasum` 驗證；安裝後執行 `codeaw-bridge tray`，選單列提供配對、ACP 安裝、設定、裝置管理與更新。macOS 也可使用 `codeaw-bridge-macos-x64-setup.dmg`／`codeaw-bridge-macos-arm64-setup.dmg`，將 `codeaw.app` 拖到 Applications 後開啟。未公證版本可能需要在「系統設定 → 隱私權與安全性」允許開啟。

Linux 桌面也可執行 `codeaw-bridge tray`。選單需要 `/usr/bin/python3`、PyGObject 和 GTK 3；可選裝 Ayatana AppIndicator。Debian／Ubuntu 套件為 `python3-gi gir1.2-gtk-3.0 gir1.2-ayatanaappindicator3-0.1`。不使用圖形選單的伺服器不需要這些套件。

可指定穩定版（`latest`）、版本 tag，或安裝路徑：

```sh
curl -fsSL https://raw.githubusercontent.com/AvianJay/codeaw/master/install.sh | sh -s -- --version latest
curl -fsSL https://raw.githubusercontent.com/AvianJay/codeaw/master/install.sh | sh -s -- --version v0.1.0
sh install.sh --install-dir "$HOME/apps/codeaw-bridge" --bin-dir "$HOME/.local/bin"
```

重跑同一指令即可更新，保留 `~/.codeaw` 的設定、配對與歷史；更新後需停止並重新啟動 bridge 程序，服務模式則執行 `codeaw-bridge service restart`。一般 `codeaw-bridge restart` 只重新載入設定，不會載入新的執行檔。Linux 若要在登入時自動啟動，需有可用的 systemd 使用者工作階段，安裝與切換步驟請參閱[服務模式](#服務模式)。

Windows 可從 [nightly release](https://github.com/AvianJay/codeaw/releases/tag/nightly) 下載 `codeaw-bridge-windows-x64-setup.exe` 或 `codeaw-bridge-windows-arm64-setup.exe`。NSIS 安裝程式以目前使用者安裝到 `%LOCALAPPDATA%\Programs\codeaw-bridge`，提供開始選單的系統匣、配對、設定與移除捷徑；可選擇登入自動啟動及桌面捷徑。安裝完成後可直接啟動系統匣。安裝包包含 runtime，Tailscale 與 ACP agents 需另外安裝。

更新會停止 bridge 與執行中的回合；移除程式會停止 bridge 並移除登入自動啟動，保留 `~/.codeaw` 的設定、配對裝置與歷史。如果已註冊 Windows 服務，需先從管理員終端機執行 `service uninstall`，更新後再重新安裝服務。NSIS 安裝程式提供英文／繁體中文介面，也支援 `/S` 靜默安裝與 `/D=<完整安裝路徑>`（`/D` 放最後，不加引號）。

從原始碼安裝：

```powershell
cd bridge
npm install
npm run build
npm link            # 之後就能直接用 codeaw-bridge 指令（或改用 node dist/index.js）
```

Windows 從原始碼執行背景／系統匣模式前，需先安裝 Visual Studio 的 C++ 桌面開發工具，並在 `bridge` 執行 `npm run build:desktop`，產生原生啟動器及選單。要從選單開啟桌面 App，另需 Flutter、C++ CMake、Windows SDK、ATL，並執行 `npm run build:desktop-app`。`npm run build:bin` 在 Windows 會建置兩者，安裝包與可攜包都包含 `client/` 和必要的 VC++ DLL。CI 的 Windows ARM64 包使用 ARM64 bridge 和系統匣，Flutter 用戶端則以 x64 建置，需 Windows 11 on Arm 的 x64 模擬支援。

第一次執行：

```powershell
codeaw-bridge init    # 建立 ~/.codeaw/config.yaml，會自動偵測已安裝的 agent
codeaw-bridge         # Windows：背景啟動並顯示系統匣；首次使用會跳出配對視窗
codeaw-bridge start   # 前景 CLI 模式；首次使用會印出配對 QR code
```

`~/.codeaw/config.yaml` 重點：

Windows 的開始選單、桌面捷徑及登入啟動都使用 `codeaw-launcher.exe`。可攜版直接雙擊這個檔案，不是命令列用的 `codeaw-bridge.exe`。啟動器透過 `CreateProcess` 在不建立主控台的情況下啟動 bridge，常駐選單為 Win32 `codeaw-tray.exe`。配對、設定等管理視窗才按需執行 PowerShell／WinForms，視窗關閉後退出。終端機的 Windows Job 原則可能限制背景程序獨立執行；若 Windows 拒絕啟動，會明確回報錯誤，可從開始選單捷徑啟動，或使用前景 `start`／正式服務模式。原生啟動錯誤會記錄操作名稱與 Windows 錯誤碼。Codex 設定若指向已刪除的版本目錄，bridge 會先查找目前註冊的桌面版本，未找到時才使用固定 CLI 安裝路徑；自訂路徑及仍存在的明確路徑不會被替換。

| 設定 | 說明 |
|---|---|
| `listen.hosts: auto` | 只綁這台電腦的 Tailscale IP 與 127.0.0.1，**不會**對區網開放 |
| `listen.port` | 預設 7860 |
| `workspaces` | 手機可以瀏覽、也可以在這些資料夾開新對話（已有 session 的資料夾一律允許） |
| `filesystem.allowAllPaths` | 預設 `false`；在電腦上選擇允許瀏覽所有磁碟／資料夾後，手機可從 C:、D: 等磁碟開新對話 |
| `agents.<id>.env` | 額外環境變數，例如給某個 agent 指定不同的 `ANTHROPIC_BASE_URL` |
| `agents.<id>.transport: agy` | 使用 Antigravity CLI 的原生 NDJSON 串流；省略時使用 ACP |
| `agents.<id>.geminiEnvFile` | 選擇讓 bridge 讀取 CC Switch 的 Gemini `.env`，只匯入 key、endpoint、預設 model |
| `notifications.ntfy` | 推播設定，見下方 |
| `mcp.enabled` / `mcp.conversations` / `mcp.instructions` / `agents.<id>.mcp` | 給 agent 的 codeaw 工具與提示詞，見[讓 agent 使用 codeaw](#讓-agent-使用-codeaw工具與提示詞) |
| `idleSessionCloseMinutes` / `idleAgentStopMinutes` | 閒置多久後釋放 agent 資源（需要時會自動恢復） |
| `autoUpdateAgents` | 預設 `true`；每天自動更新由 Codeaw 安裝的 ACP adapter，取得新模型。設為 `false` 關閉 |

其他指令：`codeaw-bridge pair`（再配對一台裝置）、`codeaw-bridge devices`（列出已配對裝置）、`codeaw-bridge revoke <id>`（撤銷裝置）。

若需瀏覽工作區以外的資料夾，在 Windows 系統匣「設定…」勾選「允許已配對裝置瀏覽所有磁碟與資料夾」，或在 YAML 加入 `filesystem: { allowAllPaths: true }` 後重新載入 bridge。此設定只能從電腦端啟用。**所有已配對裝置都能瀏覽、讀取這個 Windows 帳號可存取的檔案，並在任意資料夾啟動 agent／終端機**，包括私人資料；建議只配對可信任的裝置。不需此功能時取消勾選。資料夾限制不是 agent 或 shell 的安全沙箱，其權限仍由作業系統及 agent 設定決定。不存在的工作目錄會在啟動 agent 前直接回報錯誤。

Codex 對話可從輸入框旁的盾牌選擇權限。一般對話的 **Full access** 不顯示核准提示；想親自處理核准請求，請選 **Workspace access**。已連接 Codex 桌面的對話另提供 **完整存取（手動核准）**，只套用於該對話。這兩個手動模式都只會詢問 Codex 要求核准的動作；政策直接禁止的操作無法核准。切換從下一回合生效，不會重送已被拒絕的指令。

在新對話的「瀏覽…」選好父目錄後，按右上角的「新增資料夾」圖示，輸入名稱並建立。App 會進入新目錄，按「選這裡」即可用它開新對話；專案檔案頁也有相同按鈕。建立只限目前允許存取的目錄，不會覆蓋同名檔案，也不會自動開啟所有磁碟權限。

**預覽電腦檔案**：從專案檔案、聊天附件卡片或訊息中的檔案連結點開，使用同一個預覽頁。只需更新 App，不需更改 bridge 設定。

- 圖片與 SVG 可雙指縮放、拖曳、點兩下放大或重設。聊天卡片也會顯示 64 KiB 以內的 SVG 縮圖，開啟「節省數據」時除外。Markdown、SVG、JSON／JSONL、CSV／TSV 和 HTML 可切回原始碼。HTML 是純文字閱讀模式，不執行指令碼或載入外部資源。
- PDF 可翻頁、縮放及選取文字。DOCX 與 PPTX 顯示段落和投影片文字，不還原圖片或版面。XLSX 可切換工作表，顯示儲存值，不計算公式或套用儲存格格式。
- CSV、TSV 和 XLSX 支援上下與左右捲動，點選儲存格可查看及複製內容。每張表最多預覽 1,000 列、40 欄，長欄位會截短。ZIP 可搜尋檔名、查看路徑與大小，不會解壓到裝置。
- Android、iOS、macOS 和 Web 可手動載入音訊或影片（如 WAV、MP3、M4A、MP4、MOV、WebM），支援播放、暫停和拖曳進度，實際格式依裝置的解碼能力而定。不會自動播放。

PDF、Office、ZIP 及影音預覽透過已配對的 bridge 載入完整檔案，**不會上傳至第三方預覽服務**。超過 4 MiB、開啟「節省數據」或開啟影音時，會等你點選後才載入，可中途取消。預覽上限：PDF 32 MiB、Office／ZIP 16 MiB、影音 256 MiB；內容過大、加密、損毀或不支援時仍可下載原檔。文字檔先讀 512 KiB，可「載入更多」至 4 MiB。

**下載與分享電腦檔案**：檔案預覽頁右上角有「下載檔案」與「分享檔案」，無法預覽的檔案也有直接操作按鈕。下載完成後，可開啟 iOS／Android 的檔案儲存選單或系統分享選單；分享的是完整檔案，保留原檔名，不會傳送電腦路徑或配對 token。Web 版可下載，支援檔案分享的瀏覽器可開啟分享選單。

在檔案清單按「選取檔案」或長按項目，可多選檔案／資料夾，再按「打包 ZIP 下載」或「打包 ZIP 分享」。ZIP 保留相對路徑、中文檔名與空資料夾，重複選取的內容只打包一次；不跟隨資料夾內的 symlink／Windows junction。手機顯示下載百分比與大小，可取消並清除未完成的暫存。單檔下載不受預覽／上傳大小限制；ZIP 最多選取 500 個項目，合計 2 GiB、10,000 個檔案／資料夾。打包使用 ZIP STORE，不壓縮內容，可精確顯示傳輸進度並減少電腦 CPU 負擔。ZIP 需要更新 App 與 bridge；下載仍遵守既有配對與目錄權限，不會自動開啟其他磁碟。

聊天輸入列的「附加 → 上傳檔案」可選擇 iOS「檔案」等原生檔案選擇器。一般檔案以已配對裝置的認證上傳至電腦的 `<session cwd>/.codeaw-uploads/`，每個檔案上限 512 MiB，使用唯一名稱避免覆蓋，送出訊息時提供 agent 可讀取的本機路徑。手機與 bridge 分段讀取／寫入，Web 直接傳送瀏覽器 Blob，避免整份大檔案複製到記憶體。持續傳輸可用最長一小時；bridge 在兩分鐘沒有收到資料時終止傳輸並清除未完成檔案。選取後顯示檔名、上傳百分比與已傳／總大小；多檔案依序上傳並顯示目前檔案序號。100% 表示資料已送出，仍需等待電腦確認保存成功才會加入附件並允許送出。檔案保留在電腦供後續回合使用；不用時可自行清除該目錄。上傳或送出失敗會顯示錯誤，已成功的附件與草稿保留供重試。相簿／拍照／剪貼簿圖片及選到的 4 MiB 以下有效圖片仍使用圖片內容傳送。

手機橫向會維持精簡聊天版面；鍵盤只在輸入欄取得焦點時開啟，可點輸入欄外、拖曳聊天列表，或按「收起鍵盤」。切換對話與開啟選擇器會解除舊輸入欄焦點。Windows 互動終端機會將手機的 LF 換行轉為 PowerShell 的 Enter（CR），避免只出現 `>>` 而未執行。

聊天中自己上傳的圖片和 AI 回傳的圖片都可點擊開啟大圖，支援雙指縮放、拖曳、點兩下放大及重設縮放；重新連線後的圖片仍透過已配對 bridge 讀取。

訊息下方一個勾表示 bridge 已收到，兩個勾表示 AI 已開始處理。排隊訊息在真正交給 AI 前保持一個勾；兩個勾不表示 AI 已完成回覆。傳送中或斷線而結果不明會顯示時鐘，請先查看聊天紀錄再重試。已收到的訊息會立即清空輸入欄，斷線、切換對話或回到 App 不會把它填回草稿。

### 讓 agent 使用 codeaw（工具與提示詞）

bridge 內建一個名為 `codeaw` 的 MCP 伺服器，開新對話或重新開啟對話時自動交給 agent，不需要在 agent 自己的設定檔加任何東西：

| 工具 | agent 用它做什麼 |
|---|---|
| `show_files` | 把電腦上的檔案放進聊天。圖片內嵌預覽，其他檔案可點開、下載或分享。被展示的檔案即使在工作區之外，已配對裝置也能讀取（只限那個檔案，不含所在資料夾）；刪除對話後失效 |
| `suggest_replies` | 回合結束時，在輸入框上方顯示可點的快速回覆；點一下就當成你的下一則訊息送出 |
| `notify` | 回合進行中主動通知你。正在看該對話時只顯示在對話裡；App 開在其他畫面時顯示於 App 內；App 在背景時發系統通知；沒有任何裝置顯示時改走 ntfy。每個對話每分鐘最多 4 則 |
| `get_cpa_quota` | 讀取 CPA（CLIProxyAPI）各帳號的剩餘額度與重置時間，和 App「用量與額度」頁的資料相同，可用 `provider` 只看某個服務商。使用 bridge 上已保存的 CPA 連線（在 App 設定 →「用量與額度」連接）；不會回傳 Management Key 或任何 token，也不會兌換重置次數 |

這三個呈現工具和唯讀的 `get_cpa_quota` 不會跳出權限詢問。`show_files` 會回傳如 `<codeaw-files id="k_...">` 的標記；AI 把它單獨放一行，就能把該組檔案放在回覆上方、段落之間或下方。不放標記時，檔案會放在該回合最後一段回覆底下。這需要同時更新 bridge 和 App。

bridge 同時會告訴 agent：它正透過 codeaw 被使用、你通常在手機上且看不到電腦畫面，以及可用工具的用途。要加上自己的提示詞，在 `~/.codeaw/config.yaml` 加入（最多 4000 字元）後重新載入 bridge：

```yaml
mcp:
  instructions: |
    回覆一律用繁體中文，盡量精簡。
```

各 agent 收到提示詞的方式不同：

- **Claude Code**：透過 MCP 伺服器的 `instructions` 進入 system prompt。
- **Codex**：Codex 不讀 MCP 的 `instructions`，所以 bridge 啟動 codex-acp 時改用 `developer_instructions` 帶入，並把你在 `~/.codex/config.toml` 自己寫的 `developer_instructions` 放在前面一起保留。bridge 只讀取、不會修改那個檔案；改了它之後要重啟 agent 才會重新讀取。專案資料夾內 `.codex/config.toml` 或 Codex profile 另外寫的 `developer_instructions` 不會併入，會被這一份取代。讀不懂你的 Codex 設定時 bridge 不會動它，此時 Codex 不會收到提示詞（bridge 的記錄會有一則警告）。
- **其他 agent**：除了 MCP `instructions` 之外，也會附一小段說明在工具說明裡；自訂提示詞太長時，這一段會被截短。agent 是否真的把它交給模型取決於該 agent，可用下方指令確認。
- **不適用**：由 Codex 桌面 app 持有的對話（桌面同步），以及 Antigravity CLI（`transport: agy`）。

**Claude 桌面版開始的對話：** 在 Claude 桌面 app（Code 分頁）開始、再從 codeaw 接續的對話，紀錄裡帶有桌面 app 自己的指示，要求模型每回合用桌面 app 的 `ccd_turn` 工具更新工作清單、收尾；這些工具在 codeaw 不存在，呼叫會失敗。bridge 偵測到 Claude 紀錄由桌面 app 寫入（`entrypoint` 為 `claude-desktop*`）時，另外提供同名的 `ccd_turn` 伺服器：`update_plan` 會顯示在聊天輸入框上方的工作清單（支援 `advance` 逐步推進），`wrap_up` 的按鈕變成快速回覆。它的說明會告訴模型其他桌面工具（開新 session、面板、PR、設定等）在這裡無法使用，以及 `#local_…`、`#terminal/…` 連結在手機上打不開。在 codeaw 新開的 Claude 對話不受影響。需要更新 bridge。

同一個 Claude 對話同時由兩個 Claude Code 寫入時（桌面 app 一個、codeaw 一個），兩邊各自從自己的版本接下去寫，桌面 app 就會把對話當成被別的程式接手。所以 bridge 會讀 Claude Code 的執行中 session 登記（`~/.claude/sessions/<pid>.json`）：
- 桌面 app 開著這個對話時（登記的 `entrypoint` 為 `claude-desktop*`、程序仍在執行），bridge 在一分鐘內關閉 codeaw 自己替這個對話開的 Claude Code，前提是沒有進行中的回合、權限詢問、排隊訊息或背景 Workflow；只在手機上看、不傳訊息時也不會再開一個。
- 桌面 app 正在跑回合時，手機傳的訊息會被拒絕並說明原因，等它結束或先在桌面停止。
- 手機開著這個對話時，在桌面 app（或終端機）跑完的回合會在幾秒內出現在手機上：bridge 每 3 秒看一次 Claude Code 的對話紀錄，等那邊的回合結束後重新讀入整段對話，接著馬上關掉自己的 Claude Code，讓桌面 app 仍是唯一的寫入者。回合還在跑時不會讀，因為讀入會讓 Claude Code 回覆尚未回答的訊息、寫進對方的回合。手機傳訊息前也會先補上這些回合，不會再漏掉桌面上的對話。Codex 對話（非桌面同步模式）同樣適用。
- 手機在這個對話跑完回合後，bridge 會把對話交還給桌面 app。桌面 app 替開著的對話留著一個 Claude Code，它只在啟動時讀一次對話紀錄；不處理的話，之後在桌面傳的訊息會從手機那一回合之前接下去，那一回合就從對話裡消失。所以回合結束時，bridge 讓桌面 app 那個閒置的 Claude Code 正常結束（結束碼 0，桌面 app 不會顯示當機），並移除它在執行中 session 登記裡的項目；下一次在桌面傳訊息時，桌面 app 會從紀錄重新開始，手機的回合就在裡面。它正在跑回合時不會動它；它還有終端機指令（dev server、watcher）或背景 subagent 在跑時先等著，每分鐘再試一次。只在 Windows 上這樣做。桌面 app 的畫面要到下一次傳訊息才會出現手機的回合。
- 其他程式的回合還在跑時，第一次開啟或重新載入這個對話會被拒絕並說明原因；已經開過的對話照常顯示手上的內容，回合結束後補上。
- 重新讀入後，在 codeaw 為這個對話選的模型、模式等設定會保留。
- 已完成的 subagent 卡片不會再在重新讀入後跑到最新訊息下方。

另外，若 bridge 本身是從 Claude Code session 裡啟動（例如由 Claude 桌面 app 的 agent 重新啟動），它會先移除該 session 帶來的 `CLAUDECODE`、`CLAUDE_CODE_*`、`CLAUDE_AGENT_SDK_*`、`ANTHROPIC_DEFAULT_*_MODEL` 等變數（保留 `CLAUDE_CODE_GIT_BASH_PATH`），否則 agent 會沿用桌面 app 代管的登入，回合以「Authentication required」結束。

關閉全部：`mcp: { enabled: false }`；只對某個 agent 關閉：`agents.<id>.mcp: false`。

#### 跨 ACP 對話（選用）

在 `~/.codeaw/config.yaml` 的 `mcp:` 區塊加上 `conversations: true`，再重新啟動 bridge。啟用後，受信任的 agent 預設只能操作**同一工作目錄**內已由 Codeaw 管理的 ACP 對話；不會掃描其他專案或匯入任意原生聊天紀錄。

`list_conversations` 和 `create_conversation` 可用 `cwd` 指定另一個資料夾（絕對路徑，必須已存在，且是手機本來就能開的資料夾：`workspaces`、已知對話的工作目錄，或已開啟 `filesystem.allowAllPaths`）。每個對話第一次碰到新資料夾時，Codeaw 會在原對話確認一次。確認後，這個對話就能列出、查看、建立並傳訊息給該資料夾的對話，其他對話不受影響。

**找無專案聊天**：每個獨立的無專案聊天都有自己的工作目錄，不必從 Claude 歷史紀錄猜路徑。用 `list_conversations` 傳入 `{"projectless":true}`（不帶 `cwd` 或 `bridgeId`），確認後可在本回合分頁查看本機無專案聊天的標題、識別碼、Agent 和狀態，不會授權讀取內容。選好後用 `follow_conversation` 傳入完整 `sessionId`；已知 ID 可略過列表。首次存取時另行確認該聊天的工作目錄。授權涵蓋共用同一目錄的分支，不含其他目錄，也不能把該目錄當成專案建立新對話。

原 ACP 對話的 **Bridge 自動接受** 設為或繼承「全部接受」時，Bridge 會自動確認新資料夾與對話設定變更，並在原對話留下紀錄。這不會放寬工作目錄限制、代答表單或自動授予委派審批權。

| 工具 | 用途 |
|---|---|
| `list_conversations` | 查詢可用的 ACP agent 和同工作目錄（或 `cwd` 指定資料夾）的其他對話；`projectless: true` 查詢本機無專案對話 |
| `create_conversation` | 在指定 agent 開一個空對話；未指定時沿用目前 agent。可用 `cwd` 開在另一個資料夾 |
| `continue_conversation` | 對另一個空閒的對話送出一則訊息；在原對話放可點開的入口 |
| `steer_conversation` | 對忙碌中的對話傳訊息：`delivery: "now"`（預設）插入進行中的回合；`"after_turn"` 排在目前回合之後，由 Bridge 自動啟動 |
| `follow_conversation` | 讀取完整訊息（預設先給最新的），之後用游標只取新增內容；同時回傳狀態、排隊訊息和目前可用的操作 |
| `cancel_conversation` | 撤回自己排隊的一則訊息，或停止自己委派的回合 |
| `respond_conversation_permission` | 主 Agent 逐筆批准或拒絕已授權回合的工具請求 |
| `ask_user` | 在聊天中顯示選擇題或文字表單，不會代替權限確認；`allowBackground: true` 時 Agent 先繼續工作，你隨時回答都會自動送回 |
| `user_questions` | 查詢或撤回自己提出的背景問題 |
| `get_conversation_settings` / `set_conversation_setting` | 讀取和調整目前或指定對話的模型、思考等級及其他由 ACP 提供的底部選單設定 |

目標 Agent 支援插入且 `follow_conversation` 回傳 `canSteer: true` 時，可用 `steer_conversation` 傳送 `sessionId`、`message`，並把 `activePromptId` 當作 `promptId` 傳入，避免誤送到下一回合。委派回合只有原對話能插入，若已授予 `review` 或 `auto_approve`，變更指示時須再確認。

`continue_conversation` 會啟動新的 AI 回合，可能消耗額度或執行工具。已有回合在跑時不會插隊，目標 Agent 也不能在受委派的回合再轉派。

**接續排隊**：`after_turn` 的訊息會立即回傳並按順序執行，發訊的回合結束後仍有效，目標也不必支援插入。手機上看得到來源，可以逐則撤回。停止對話會清掉排隊訊息，不會自行重新開始；上一回合失敗或 Bridge 重新啟動時會先暫停，由你按「立即送出」，或等下一回合正常完成後接續。排隊訊息一律使用一般權限確認。

手機明確選擇排隊時會依序送出；只有 `auto` 可優先送出。Agent 取消自己的委派回合時，會撤回該回合未回答的問題並清掉自己排入的訊息；其他 Agent 排入的工作和使用者已回答、尚待送出的訊息會保留並暫停。

**背景問題**：預設保留 7 天，對話列表會顯示「待回答」。回答會連同原問題插入進行中的回合、排隊，或開啟新回合。停止對話時，未回答的問題會一併撤回。

Bridge 只記錄工具呼叫次數，不設次數上限。你直接傳訊息啟動的回合（含夥伴）及其本機委派沒有整回合倒數；手動停止主回合仍會一起停止本機子任務。背景工作、排程和跨電腦接收的委派仍有時限。模型呼叫額度、單次工具逾時及權限確認不變。

- **你親自確認（`user`，預設）**：權限提示照原本的方式出現在目標對話。
- **主 Agent 審查（`review`）**：你先在原對話授權這個回合。主 Agent 之後可以逐筆選「允許一次」或「拒絕一次」；你也仍可在目標對話處理。
- **自動批准（`auto_approve`）**：你先在原對話授權這個回合。只會自動選目標 Agent 提供的「允許一次」，不會選「永遠允許」、解除沙箱、改變系統權限或回答表單。

設定工具只接受 Agent 有提供的選項，不改成新對話的預設。切換模型後可重新讀取可用思考等級；除「全部接受」外，權限或模式變更會先請你在 App 確認。

這個 MCP 伺服器只聽 `127.0.0.1` 的隨機埠，不會出現在 Tailscale 位址上；每個對話有自己的 token，和裝置配對的 token 互不通用。

從原始碼確認某個 agent 是否真的拿到工具與提示詞：

```powershell
cd bridge
npx tsx scripts/mcp-smoke.ts claude            # 只檢查 agent 是否連上工具，不送訊息
npx tsx scripts/mcp-smoke.ts codex --prompt    # 再送一則訊息實測工具與提示詞（會消耗該 agent 的額度）
```

實測 Claude 桌面版對話的 `ccd_turn` 工具與 Antigravity CLI（會消耗額度；從原始碼啟動暫時的 bridge，把桌面對話複製到私有的 `CLAUDE_CONFIG_DIR`，不寫入你的 Claude／AGY 紀錄；金鑰只從環境變數讀取、不會印出）：

```powershell
cd bridge
npx tsx scripts/live-agents-smoke.ts --claude-command <claude-agent-acp> --desktop-transcript <桌面對話.jsonl> --claude-model haiku --agy-command agy --agy-model "Gemini 3.8 Flash Low (CPA)"
```

### 讓外部 App 連接 codeaw（MCP）

Claude Desktop、Cursor、Codex 等 MCP 客戶端可以透過 bridge 的 `/mcp` 或 `codeaw-bridge mcp` 使用 codeaw。請見[外部 MCP 設定與配對](docs/external-mcp.md)。

### 夥伴（喵喵）

夥伴是 bridge 內建的 agent，直接呼叫 OpenAI Responses 或 Chat Completions 相容的 API（OpenAI、CLIProxyAPI 等；CPA 也會替 Claude、Gemini 模型轉換格式），不需要另外安裝 ACP adapter。在 App 的「設定 → 夥伴」或首頁夥伴卡片選擇[自訂端點、Den 或 CPA](docs/companion-providers.md)，可自動讀取模型清單、搜尋完整 ID，或手動輸入。Den 使用獨立 API key，不使用裝置配對憑證。CPA 經你確認後可建立並套用專用金鑰。新版 App 新增的模型 key 只存在電腦的私人憑證目錄，`config.yaml` 只記錄參照，不會把金鑰傳回 App。仍可自行寫入舊格式設定（此時請保護含明文 key 的設定檔）：

```yaml
companion:
  enabled: true
  baseUrl: https://your-cpa.example     # 只有網域時自動加 /v1
  apiKey: sk-...
  protocol: responses                    # 或 chat（Chat Completions）
  paused: false                          # 暫停新回合、排程與任務，不中斷執行中的工作
  model: claude-sonnet-5-5               # 聊天中可切換；清單來自 /v1/models
  effort: medium                         # default / low / medium / high / xhigh / max
  fast: false                            # service_tier: priority
  mode: ask                              # 新對話預設先詢問
  # utilityModel: gpt-5-mini              # 選填。啟用回合後的記憶建議，也用於對話摘要
  dailyMemoryCalls: 20                    # 每個本機日的整理呼叫上限，0 關閉整理，不影響摘要
  contextWindowTokens: 65536              # 模型上下文預算（含輸出預留），請配合模型調整
  persona: { name: 喵喵, petId: miu-meo } # petId：~/.codex/pets 下的 Codex 寵物
  briefing: { enabled: true, time: "07:30" }
  checkins: { enabled: true, everyHours: 3, from: "09:00", to: "22:00" }
  quietHours: { from: "23:00", to: "07:00" }
  importClaudeMcp: false                 # 開啟後會讀取 ~/.claude.json 的個人與專案設定
  disabledMcpServers: []
```

- **角色與頭像**：到「設定 → 夥伴 → 角色」套用範本或編輯名字、個性與語言。儲存後從下一輪回覆生效，不清空原本的記憶。頭像可用預設貓咪、Codex 動態寵物或自選圖片（8 MiB、2400 萬像素以內）。自選圖片只取第一幀，保留比例與透明度，最長邊 512 px，不會傳給模型。儲存其他頭像會移除舊的靜態圖。
- **角色檔案**：點夥伴聊天室頂端的名字，或從「設定 → 角色 → 角色檔案」查看、編輯和複製 Markdown。`IDENTITY.md` 是名字、角色、氣質和招牌表情；`SOUL.md` 是個性提示詞；`STYLE.md` 是語言與回覆風格。它們是同一份 `companion.persona` 設定的檢視，不會在專案裡建立檔案。角色文字會傳給聊天模型，請勿填入金鑰。
- **透過對話改角色**：直接傳「以後吐槽一點，回答短一點」、「把你的名字改成阿墨」或 `/persona style 先講結論` 就會儲存，不用再批准。對於需要夥伴自己擬定內容的要求，它會透過 `persona_update` 列出準備修改的欄位，確認一次。儲存後所有夥伴聊天從下一輪生效。排程和委派不能自行改角色；角色文字的修改不會變更頭像、工具權限、供應商或使用者記憶。
- **聊天室動作**：直接說「揮手、轉一圈，再跳一下」。夥伴能自己選擇最多四個連續動作，播完回到對話狀態。不生圖、不改設定。轉圈是本機轉身特效，不會憑空畫出背面；想換畫風或動作可說「畫一組待機轉圈動畫」。
- **即時姿勢**：在回合進行中，夥伴也能切換思考、工作、寫程式、閱讀、搜尋、寫作、測試、覆查和回覆等姿勢。使用現有圖集和本機特效，回合結束或需要你回覆時會恢復，不會偽造執行狀態。
- **直接生圖及參考圖**：在夥伴聊天室選「＋ → 直接生圖」或送出 `/image 圖片描述`。同一則訊息可附最多四張相片，不需聊天模型支援看圖；送出即同意一次可能計費的請求。預設優先用已偵測到的 `gpt-image-2.6`，可自行指定模型。自然語句也可讓夥伴提案並請你確認一次。若要用公開原圖網址或授權專案內的檔案，詳見[參考圖來源與權限](docs/image-sources.md)。
- **聊天內生圖**：啟用支援 `/images/generations`、提供內嵌圖片（base64、data URI 或圖片本體）的連線（HTTPS 或本機 HTTP；Den 不支援）。夥伴會選擇動作和要替換的位置，聊天卡片預選偵測到的生圖模型，可先修改描述或模型。按「確認產生」才會送出，服務商可能收費，取消也可能已計費。只傳模型、描述和必要的分格指示，不上傳原圖、記憶或對話，不下載回傳的外部網址。30 分鐘內可確認，最多保留四份提案。
- **預覽與套用**：每次只產生一張靜態頭像或 4×2 動畫圖，沒有自動付費重試。工作動作可用完整八格；其他動作按原軌格數選取分格，保留圖集的其他動作與視線。原圖集載入失敗時可用同一張生成圖重做預覽。滿意再直接在聊天儲存，有舊動畫時可先匯出備份。設定裡的手動編輯與匯入仍可使用。
- **顯示方式**：夥伴右上角的調整圖示或一般對話的「更多 → 顯示與執行紀錄」。精簡保留回覆、批准、警告、失敗與異動；摘要合併連續查閱；詳細保留每筆工具與耗時。夥伴和其他對話的偏好分開記住，不會改變省流量設定。
- **執行紀錄**：從對話、待辦、用量或夥伴「動態」查看執行詳情、共用預算、上下層關係、操作結果及產出檔案。任務、排程和具來源的記憶版本也能連回相應回合。工具批准前可先點「檢視授權範圍」，查看原始要求不會批准操作。
- **任務**：在夥伴的鬧鐘圖示 →「任務」建立手動、每日、固定間隔或其他任務成功後執行的工作。監看指定的本機記憶時，只有版本改變才呼叫模型。靜音及安靜時段仍將結果保留在目標對話；展開任務可查最近 50 筆紀錄。「任務」頁也能暫停夥伴、複製不含金鑰與記憶的個人設定。
- **指定執行者**：預設只有唯讀夥伴。要使用既有 ACP 對話，需在電腦的 `runtime.allowBackgroundDelegation` 明確設為 `true`，再從任務編輯器選擇並授權。只提供 Bridge 建立、非桌面連結且推理強度已知為中或以下的合格對話。執行者沿用自己的歷史、工具與作業系統權限，不是隔離環境；Bridge 不自動批准工具。更改對話設定後需重新建立授權。
- **模型**：常用模型優先，搜尋名稱或完整路由可找到其他選項；選取後仍使用原始 ID。夥伴的連續查閱可展開查看，耗時與速度放在回覆的更多選單。
- **工具**：`shell`（Windows 用 PowerShell）、讀寫與編輯檔案、搜尋、`fetch_url`、GPT 模型的網路搜尋、記憶與排程工具，加上 bridge 自己的 codeaw 工具（`show_files`、`suggest_replies`、`notify`、`ask_user` 與對話工具；夥伴的聊天一律可用對話工具，把工作交給 Claude Code／Codex）。MCP 截圖等圖片會直接交給模型看。
- **升級**時請一併更新 App 與 bridge。舊版由夥伴建立的排程會停用，請到「夥伴 → 排程」逐筆核准。手動建立的排程與內建簡報、例行關心沿用原設定。已儲存的對話模式和明確設定的 MCP 匯入選項會保留，請檢查舊對話是否仍使用 `full`。
- **記憶**保存在 `<資料目錄>/companion/memory/`。夥伴提出的寫入、刪除或核心檔案更新會先出現在「記憶」頁。只有接受後才會生效。手動編輯直接生效，忘記的記憶可在 30 天內復原。舊日誌仍可搜尋。「版本紀錄」可查看每筆記憶與核心檔案最近 20 個版本的內容和來源。版本存於 `.history/`，外部修改會在下次讀取時記錄，刪除後版本隨記憶一起移到垃圾桶。
- **記憶範圍**：預設 `local_private` 可供本機夥伴的不同對話和排程查詢；`session` 僅供來源對話查詢。已配對裝置仍能管理全部記憶。夥伴每回合只選取相關索引，委派給其他 agent 時不會自動附上記憶庫。排程不會帶入主對話紀錄、摘要、核心檔案或限定對話的記憶。
- **模型用量**：填入 `utilityModel` 後，會額外傳送對話片段和相關記憶索引以提出建議，長對話也可能送出舊內容供摘要。記憶頁顯示當日整理次數；失敗也計次。沒有設定或摘要失敗時，只送出能容納的完整近期回合，不會改用聊天模型做摘要。即使服務商不回報用量，仍會估算輸入大小；單一回合過大時會要求縮短。
- **排程**由電腦端執行。夥伴建立的草稿要先核准，修改後需重新審核。喚醒時只能查時間、記憶和排程，無法查網頁、操作檔案、呼叫 MCP 或追蹤其他對話。一般提醒在 12 小時內可補跑，允許靜默的排程限 30 分鐘並遵守勿擾時段。重啟時若上次已開始派送、結果不明，會在「動態」記錄錯過，不會自動重送。
- **權限**預設為 `ask`。背景指令、`fetch_url` 和取消排程需要單次核准。夥伴的權限請求不套用 Bridge 自動接受。背景指令預設 120 秒、最長 30 分鐘，逾時會嘗試停止。只在信任設定來源時啟用 MCP，連線本身就可能啟動本機程式。
- **風險**包括 `full` 允許直接執行前景指令和 MCP 呼叫。原生檔案工具限制在對話目錄、工作區與唯讀上傳檔案，保護 Bridge 狀態。Shell、MCP 與受委派的外部 agent 仍有各自的系統權限，可能讀取、修改或傳送資料。

### ACP agent 安裝器

Windows 系統匣與 macOS 選單列都可開啟「安裝 ACP agent…」，也能執行 `codeaw-bridge agents --window`。安裝器從 [ACP registry](https://github.com/agentclientprotocol/registry) 載入可用 agent，顯示版本、平台支援與安裝進度。

已經在電腦上安裝 agent 時，可按「自動檢測支援的 ACP」：bridge 偵測 Claude Code、Codex、Kimi、Hermes、Oh My Pi、DeepSeek Harness 與 Antigravity 的啟動器，自動將新找到的項目加入設定，顯示新增與已存在的清單。偵測不需要連線 ACP registry，既有的自訂路徑、環境變數與停用狀態都會保留。新增後在同一視窗按「重新啟動 bridge」套用，無須手動編輯 config；重啟會中止執行中的回合。

所有平台都可使用 CLI：

```powershell
codeaw-bridge agents list
codeaw-bridge agents install claude-acp
codeaw-bridge agents install codex-acp
codeaw-bridge agents install kimi
codeaw-bridge agents install antigravity-acp
codeaw-bridge agents update   # 立即檢查 ACP adapter 更新（平常每天自動檢查）
codeaw-bridge restart    # bridge 已啟動時，重新啟動以套用安裝；會中止執行中的回合
```

agent 安裝在設定檔旁的 `agents/`（預設 `~/.codeaw/agents/`），不需要管理員權限或修改 PATH。npm agent 需要本機 Node.js 與 npm，Python agent 需要 [uv](https://docs.astral.sh/uv/)；二進位 agent 直接下載符合平台的 ZIP、tar.gz 或執行檔，registry 提供 SHA-256 時會驗證。安裝失敗可重試，原版本與設定保持可用；更新會保留 YAML 註解、agent 環境變數、自訂名稱與啟用狀態。登入、API key 與其他 agent 設定仍沿用本機設定。DeepSeek Harness 目前仍使用上方的 npm 安裝方式；Hermes Agent 目前不在 ACP registry，請依下方指引安裝。

**每日自動更新（新模型）**：新模型通常隨 adapter 新版發佈。bridge 執行時，啟動約 2 分鐘後與之後每天（本機日期）檢查一次 ACP registry，自動更新所有由 Codeaw 安裝在 `agents/` 的 ACP adapter（含停用中的），不更動自行安裝的 adapter、AGY 等原生傳輸與 Codex Desktop。新版本先安裝到新目錄，並完成一次 ACP initialize 才寫入設定；失敗時保留原版本，每小時重試。執行中的 agent 等到它的所有對話都沒有進行中的回合、權限詢問、排隊訊息或背景工作時，才單獨切換到新版本，不重啟 bridge、不中斷終端機或遠端桌面；手機正在看的對話會自動重新開啟，模型選單即顯示新清單。保留目前與前一版安裝，更舊且超過一天未用的版本會自動刪除。狀態記錄在 `agent-updates.json`。

macOS 的 npm 安裝器會先檢查 Node.js／npm；若缺少或損壞，會下載官方 Node 24、驗證 SHA-256，放在設定旁的 `runtime/node/`，不更動 Homebrew 或系統 Node。新設定只列出真正找到的 ACP 執行檔，不再自動加入未安裝的 Claude。

### Hermes Agent

先依照 Hermes 的[官方安裝指引](https://hermes-agent.nousresearch.com/docs/getting-started/installation)安裝，並確認已啟用 [ACP 支援](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp)。在本機執行 `hermes model` 設定 provider 與模型，再以 `hermes acp --check` 檢查 ACP 環境。

bridge 會在建立設定時偵測 PATH 上的 `hermes`，以 `hermes acp` 啟動 Hermes Agent，沿用 Hermes 本機的設定、認證、記憶與 skills。

如果已經有 `~/.codeaw/config.yaml`，在既有的 `agents` 區塊加入以下項目，再執行 `codeaw-bridge restart`：

```yaml
agents:
  hermes:
    name: Hermes Agent
    command: hermes
    args: [acp]
    env: {}
    enabled: true
```

若 `hermes` 不在 bridge 的 PATH 上，將 `command` 改為啟動器的完整路徑；也可改用 `command: hermes-acp` 搭配 `args: []`。

### Oh My Pi

先依照 [Oh My Pi 官方說明](https://github.com/can1357/oh-my-pi) 安裝並完成本機 provider／模型設定。Oh My Pi 自帶 `omp acp`，bridge 沿用 `~/.omp` 的設定與認證。建立設定時會偵測 PATH 上的 `omp`；Windows 也會偵測 `%LOCALAPPDATA%/omp/omp.exe`，因此預設安裝位置不在 PATH 時仍可使用。

如果已經有 `~/.codeaw/config.yaml`，在既有的 `agents` 區塊加入以下項目，再執行 `codeaw-bridge restart`：

```yaml
agents:
  omp:
    name: Oh My Pi
    command: C:/Users/lolha/AppData/Local/omp/omp.exe
    args: [acp]
    env: {}
    enabled: true
```

將 `command` 改成自己的安裝路徑；已在 PATH 時可使用 `command: omp`。使用原生 ACP，支援串流對話、工具呼叫、圖片、權限批准、問題表單，以及模型／推理強度／模式切換。已保存的 Oh My Pi 對話可透過 ACP 列出與接續，bridge 也保留經 Codeaw 進行的聊天歷史。回合中的新訊息由 bridge 排到下一回合。

### DeepSeek Harness

bridge 會在建立設定時偵測 PATH 上的 `dsh`，以 [`dsh --profile acp`](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md) 啟動 DeepSeek Harness。沿用 Harness 本機設定與認證；使用 API key 時，讓 bridge 啟動環境提供 `DEEPSEEK_API_KEY`。

如果已經有 `~/.codeaw/config.yaml`，在既有的 `agents` 區塊加入以下項目，再執行 `codeaw-bridge restart`：

```yaml
agents:
  deepseek:
    name: DeepSeek Harness
    command: dsh
    args: [--profile, acp]
    env: {}
    enabled: true
```

Harness 的 [ACP server](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) 支援列出、接續與關閉對話，但不回放既有訊息。經 bridge 進行的對話由 bridge 保留歷史；首次接續其他客戶端建立的 Harness 對話時，不會補傳舊訊息。

### Google Antigravity

優先使用官方 [Antigravity CLI](https://antigravity.google/docs/cli/install)。Windows 可執行 `irm https://antigravity.google/cli/install.ps1 | iex`，確認 `agy --help` 可用。bridge 新建設定時會分別偵測 `agy` 與 Gemini CLI（若已安裝）；同時安裝兩種 Antigravity 傳輸時優先使用 CLI。若要使用 Antigravity CLI，可將下列項目加入既有設定：

```yaml
agents:
  antigravity:
    name: Antigravity CLI
    command: agy
    transport: agy
    args: [--model, gemini-3.8-flash-low]
    env: {}
    enabled: true
```

bridge 將官方 [headless NDJSON](https://antigravity.google/docs/cli/headless/) 轉成手機使用的 ACP 訊息。每個聊天有獨立程序；串流文字、工具參數／結果、token 用量及原生 conversation ID 都會保留。關閉或重啟 bridge 後以同一 ID 續聊。模型／推理強度／Plan 設定作用於下一回合，重新啟動該聊天的 CLI 並接續原對話，不中斷正在執行的回合。模型清單讀取 `agy models`，亦可輸入 AGY 支援的自訂模型名稱。

工具列會依實際操作顯示：讀取、寫入、編輯的檔案顯示檔名並附上路徑，指令顯示指令本身，輸出去掉 AGY 加上的時間前言（非 0 的結束碼會保留）。聊天標題取自第一則訊息。供應商錯誤會改寫為「供應商回應 HTTP 狀態：原始訊息」並附建議，例如路由不支援該模型時提示改選其他模型（含 `customModelsConfig` 自訂模型）。AGY 設定為 `"modelProvider": "gemini"` 卻拿不到 `GEMINI_API_KEY` 時（例如 CC Switch 的 Gemini 目前選「Google Official」，`geminiEnvFile` 被清空），bridge 不啟動 AGY，直接說明原因與修正方式；檔案不存在視為空白。

AGY headless 只接受文字及文字檔案參照；沒有 inline 圖片、即時權限批准、一般問題表單或回合中插話的控制介面。後續訊息會排到下一回合；需批准但本機規則未允許的工具由 AGY 拒絕。bridge 不會自動加入 `--dangerously-skip-permissions`，請在 AGY 的 `permissions.allow` 設定需要的規則。停止只終止該聊天的程序，其他聊天繼續。此 transport 只列出經 Codeaw 建立的聊天，既有 TUI 聊天請在 AGY 使用 `/resume`。

**自訂 provider／CC Switch：** AGY 官方支援 Gemini-compatible API。在 `~/.gemini/antigravity-cli/settings.json` 加入 `"modelProvider": "gemini"`，並在上述 agent 的 `env` 提供 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`。endpoint 應是根網址，例如 `https://api.example.com`，AGY 自行加上 `/v1beta/...`。金鑰只在電腦提供給指定 endpoint，不需要手機保存；設定檔與 `.env` 請勿加入 Git。

AGY 本身不讀 `.env`。要沿用 CC Switch 的 Gemini provider 切換，可在 agent 加入 `geminiEnvFile: ~/.gemini/.env`；bridge 只讀取 `GEMINI_API_KEY`、`GOOGLE_GEMINI_BASE_URL`、`GEMINI_MODEL`，每個新程序重新讀取，變更 provider 時於下一回合重啟續聊。agent 明確設定的 `env` 優先於 `.env`，`args` 的 `--model` 優先於 `.env` 的預設模型。官方 Google 登入需移除 AGY 的 `modelProvider`，此檔案轉接不會替你切換登入模式。CC Switch 3.20.4 的 AGY 原生整合仍是[未合併 PR](https://github.com/farion1231/cc-switch/pull/7413)；上述方式由 bridge 轉接，亦可指向 CC Switch Gemini local routing 的 endpoint。該版本的 Gemini 串流[有用量統計未記錄的回報](https://github.com/farion1231/cc-switch/issues/7738)，不代表請求失敗。

**CPA 的 Flash Low：** 某些 CPA 僅公布 `gemini-3.8-flash-high` 路由，直接請求 `gemini-3.8-flash` 會找不到 provider。CPA 支援[模型名括號指定推理強度](https://help.router-for.me/configuration/thinking)，可在 AGY 設定中明確新增自訂模型，再將 agent `args` 的 `--model` 設為該 label：

```json
{
  "modelProvider": "gemini",
  "customModelsConfig": {
    "customModels": {
      "cpa-gemini-3.8-flash-low": {
        "modelName": "gemini-3.8-flash-high(low)",
        "apiProvider": "API_PROVIDER_GOOGLE",
        "maxTokens": 1048576
      }
    }
  }
}
```

此自訂模型的 Low 由 CPA 的 `(low)` 後綴指定，AGY 不接受對該 label 另傳 `--effort`；手機只顯示該模型與模式選項。需要其他強度時可另外建立 Medium／High label。endpoint 仍使用 `GOOGLE_GEMINI_BASE_URL`，可透過 CC Switch 的 `.env` 切換；實際模型及強度仍需由 provider 支援。

**獨立 ACP server：** 若需要官方 ACP transport，可以繼續使用以下安裝方式，設定中省略 `transport: agy`：

從 [ACP registry 的官方 Antigravity 項目](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json) 下載符合作業系統與 CPU 架構的 `distribution.binary` 壓縮檔並解壓縮。將解壓縮目錄加入 PATH；macOS／Linux 也需讓 `agy_acp_server.par` 有執行權限（`chmod +x agy_acp_server.par`）。這是獨立的 ACP server，無須安裝 `agy` CLI。

bridge 建立設定時會偵測 Windows 上的 `agy_acp_server.exe`，或 macOS／Linux 上的 `agy_acp_server.par`；Linux 會依 registry 設定傳入 `--uid=`。尚未登入時，「新對話」會列出 agent 支援的登入方式：選擇 Google 帳號、Gemini API 金鑰等方式後按「登入並開始」。Google 登入須在執行 bridge 的電腦上完成；API 金鑰沿用電腦上的環境設定。登入成功後自動建立原本選擇的對話，之後沿用儲存的認證。App 與 bridge 都需更新才支援這個流程。

如果已經有 `~/.codeaw/config.yaml`，在既有的 `agents` 區塊加入以下 Windows 設定，再執行 `codeaw-bridge restart`：

```yaml
agents:
  antigravity:
    name: Google Antigravity
    command: agy_acp_server.exe
    args: []
    env: {}
    enabled: true
```

macOS 將 `command` 改成 `agy_acp_server.par`；Linux 另將 `args` 改成 `["--uid="]`。未加入 PATH 時，`command` 可填入執行檔的完整路徑。

Windows 的 `agy_acp_server.exe` 每次啟動會由 PyInstaller 解壓縮，可能需要數十秒。bridge 會將暫存檔放在 `data/tmp/agy-acp`，在程序退出後清理，並在重新啟動時回收已失去 bridge 與 agent 程序的目錄。閒置清理會略過仍在初始化的 agent。舊版留在系統 Temp 的殘留可執行 `powershell -NoProfile -File bridge/scripts/cleanup-agy-temp.ps1` 清理；只處理帶有 Antigravity 標記、超過 24 小時且未被執行中 agy 使用的 `_MEI` 目錄。

### Windows Codex 桌面同步

Windows 上的 `codex` agent 預設啟用桌面同步。先在 ChatGPT desktop app 的 Codex 頁面開啟對話，再從 codeaw 載入同一個 session。bridge 透過桌面 IPC 訂閱該對話，將手機的操作交給原 owner；不會為這條對話再啟動一個 ACP runtime。App 標題列會顯示「桌面同步」。

長聊天的桌面快照分段接收時只組裝一次；後續變更只複製被修改的狀態路徑，避免每段資料或每次更新都重複複製整段歷史。桌面仍需先載入聊天，恢復速度也取決於歷史大小與電腦效能。

支援雙向訊息、圖片、串流回覆、命令與檔案變更、桌面發起的回合、插話、手機排隊、停止、工具批准，以及一般問題／MCP 表單回覆。手機斷線時桌面工作繼續；桌面 IPC 斷線後 bridge 會重新尋找 owner 並補齊歷史。電腦重開機後，已綁定桌面的聊天會先顯示 bridge 保存的歷史，再自動等待桌面 owner 恢復；桌面未連線時保留草稿並停用送出。若桌面尚未開啟此聊天，請在 Codex 桌面開啟，手機會自動接上，不需重開 App。恢復時以桌面快照取代舊歷史，保留送達紀錄，不覆蓋桌面最新設定。發送結果不明的訊息不會自動重送。選擇「停止桌面同步」只解除訂閱並取消尚未發送的手機排隊訊息，桌面正在執行的工作會繼續。

沒有桌面 owner 的對話與從 codeaw 新建的對話，仍使用原有 ACP 模式。已經附加過桌面的 session 會記住這個連接方式：owner 不可用時會提示重新連接，不會悄悄改成另一個 runtime。手機可修改模型、推理強度、權限模式與 Default／Plan 協作模式；變更交由桌面 owner 套用並確認，作用於下一回合，進行中的回合保持原設定。模型清單讀取本機 Codex catalog metadata，也可輸入自訂模型 ID；實際可用性依帳號及桌面版本。刪除對話、特殊選擇器、密碼問題及 URL 授權流程，請在桌面操作。

回合進行中一般「送出」會直接插入目前回合，長按「送出」則排到下一回合。bridge 會提供桌面新版 IPC 所需的訊息還原上下文並檢查接受結果；插入未獲確認會回報錯誤，避免誤稱成功。切換下一回合的模型設定不會中斷插話所在的回合。

桌面 IPC 是內部介面，桌面更新可能需要同步更新 bridge。bridge 會從已安裝 app 的程式包讀取 IPC 方法版本表，不讀取桌面認證檔。可以在 agent 設定中關閉桌面同步，或指定其他 IPC／程式包位置：

```yaml
agents:
  codex:
    name: Codex
    command: codex-acp
    args: []
    env: {}
    enabled: true
    desktopSync: false
    # 或 desktopSync: { pipe: '<IPC pipe>', archivePath: '<app.asar>' }
```

關閉此功能後，已標記為桌面同步的對話需要重新啟用才能開啟。設定變更在重新啟動 bridge 後生效。此版針對 Windows 本機 Codex；Claude Code 仍沿用原有的 ACP 接續方式。

### 系統匣與背景運行

Windows 執行 `codeaw-bridge tray`（或不帶指令）後可以關掉終端機，bridge 會繼續在背景運行。重複啟動會連到同一個 bridge，同一桌面只會有一個系統匣圖示。雙擊圖示開啟 App，右鍵選單提供：

- **開啟 App**：啟動 `client/codeaw.exe`（Flutter Windows），不開 Edge、不載入瀏覽器擴充功能，也不需要 `web/`。本機一次性配對資料經匿名管線傳入，不出現在程序參數。重複開啟會切換回同一視窗。更新或移除前請先關閉桌面 App。
- **通知**：桌面 App 在背景時用 Windows 通知顯示權限請求、回合完成、錯誤及 agent 訊息，點擊回到對話。只有系統匣、沒有任何用戶端連線時，改送不含對話內容的簡短系統匣通知。顯示方式仍受 Windows 通知設定與勿擾模式控制。
- **配對手機**：QR code、可複製的網址與配對碼、五分鐘倒數、重新產生配對碼及配對成功提示。也能執行 `codeaw-bridge pair --window`。
- **設定**：連接埠、工作目錄、agent 開關、ACP agent 安裝與閒置時間。保留 YAML 註解及進階欄位；儲存後重啟，若新連接埠無法使用則回復原設定。也能執行 `codeaw-bridge settings`。
- **已配對裝置**、**開啟日誌**、**登入後自動啟動系統匣**、**重新啟動 bridge**。
- **關閉系統匣**：bridge 繼續運行；**停止 bridge 並退出**：停止 bridge 與 agent。

設定儲存、重啟與停止會中止正在執行的回合，視窗會先提醒。三平台透過本機 IPC 取得精簡狀態與操作要求，不把管理功能暴露給 HTTP。macOS 沿用 AppKit 選單列，未連線時有新事件會在圖示旁顯示圓點。Linux 使用 AppIndicator／StatusNotifierItem，取決於面板是否提供支援，而非判斷 GNOME、Xfce 或 KDE 的名稱。沒有可用面板時會以 GTK 視窗列出相同操作，包含配對、基本設定、裝置清單、ACP 安裝、更新檢查及重啟。簡短提醒走桌面 D-Bus 通知服務。macOS 和 glibc Linux 的「開啟 App」直接啟動同包的 Flutter 桌面版，沿用本機配對與背景通知；「開啟網頁版」才會使用預設瀏覽器。Linux 桌面版以 Ubuntu 22.04（glibc 2.35）為建置基準，需要 GTK 3、libsecret 和已解鎖的 Secret Service（例如 GNOME Keyring）；musl 套件保留網頁版，不含 glibc 用戶端。

所有平台都可使用以下指令，`--config` 可以管理不同設定檔的程序：

```powershell
codeaw-bridge start --background    # 不顯示系統匣的背景模式
codeaw-bridge status                # 執行狀態、PID、連線數與監聽地址
codeaw-bridge restart               # 重新載入設定並重啟
codeaw-bridge stop                  # 等待 bridge 正常停止
```

本機管理透過 Windows named pipe／Unix socket，沒有新增可從手機連線呼叫的管理 HTTP API。背景／服務模式不會把配對碼寫進日誌。

### Bridge 更新

Windows 系統匣的「Bridge 更新…」可檢查版本、切換 `release`／`nightly` 頻道，並下載更新。也可執行 `codeaw-bridge update --window` 開啟更新視窗。

```powershell
codeaw-bridge update check
codeaw-bridge update check --channel nightly
codeaw-bridge update install     # 已安裝的 Windows 版：驗證後靜默安裝並自動重啟
codeaw-bridge update download    # 下載目前平台的可攜版並驗證
```

bridge 啟動後會自動檢查所選頻道；已安裝的 Windows 版本發現新版後會自動下載、驗證並以靜默安裝器更新，再重新啟動 bridge，不需要點擊。下載會檢查檔案大小及 SHA-256；nightly 會比較建置編號。頻道選擇保存在設定資料夾，不修改 agent 設定。安裝更新會中止執行中的回合，保留設定與配對裝置；已註冊 Windows 服務時仍需先移除服務再更新。安裝程式會先等舊的 bridge 結束，最後才換上新的 `codeaw-bridge.exe`；有檔案無法寫入時，更新會失敗並保留原本的 bridge，不會略過檔案後仍回報成功。其他 App 正在執行 `codeaw-bridge mcp` 也能更新，那個 App 下次啟動它時才會用到新版。可攜版、Linux、macOS 或從原始碼執行時，使用 `update download` 取得已驗證的壓縮檔，停止 bridge 後解壓並替換執行檔與 `web/`。下載保存在設定資料夾的 `updates/`，更新完成後可刪除。

Windows 更新器由獨立程序執行，不隨舊 bridge 關閉。安裝後會等系統匣啟動才標記更新完成；若啟動失敗，最多重試兩次，不會重跑安裝程式。若 bridge 已在背景運行但沒有系統匣圖示，可從開始選單開啟「codeaw bridge」，或執行 `codeaw-bridge tray`，不必停止 bridge。

安裝或重新啟動逾時、失敗會記錄在設定資料夾的 `bridge-update.log` 與 `bridge-update-attempt.json`；同一更新不會在每次啟動時反覆自動安裝、停止 bridge。可從系統匣重新檢查更新並手動重試，或執行 `codeaw-bridge update install`；新的建置仍會自動檢查。

CI 發布 `bridge-update.json`，包含各平台安裝包與可攜版的網址、大小及 SHA-256，並將版本、建置編號、頻道與目標平台寫入執行檔。首次發布更新 manifest 前，檢查會提示該頻道尚未提供更新資料。

### Windows 防火牆

如果手機連不上，但電腦自己可以連，請用系統管理員身分允許來自 tailnet 的連線：

```powershell
New-NetFirewallRule -DisplayName "codeaw-bridge (Tailscale)" -Direction Inbound -Protocol TCP -LocalPort 7860 -RemoteAddress 100.64.0.0/10 -Action Allow
```

### 開機自動啟動

Windows／macOS 可從系統匣或選單列勾選「登入後自動啟動」，或使用指令（不需要管理員權限）：

```powershell
codeaw-bridge autostart install
codeaw-bridge autostart status
codeaw-bridge autostart uninstall
```

登入啟動採用使用者的 Windows Run 登錄項目，以隱藏視窗啟動，會沿用本機設定；若 bridge 已由服務啟動，登入時只附加系統匣。舊的 `bridge/scripts/autostart.ps1` 保留為相容入口，也會移除舊版登入排程。

macOS 登入啟動使用 `~/Library/LaunchAgents/tw.codeaw.*.tray.plist`，下次登入後啟動選單列；若 Bridge 已在背景運行，只附加選單列。從 DMG 安裝後，請先把 App 放進 Applications 再啟用，避免啟動路徑指向已卸載的磁碟映像。

### 服務模式

```powershell
codeaw-bridge service install
codeaw-bridge service start
codeaw-bridge service status
codeaw-bridge service restart
codeaw-bridge service stop
codeaw-bridge service uninstall
```

- **Windows**：使用真正的 Windows SCM 服務，延遲自動啟動、異常退出時重啟；安裝前先停止既有 bridge。安裝／管理需管理員終端機，安裝時會在本機要求目前 Windows 帳號的密碼（非 Windows Hello PIN），讓服務沿用該帳號的 agent 設定與權限。密碼由 Windows 服務管理保存，bridge 不會寫入檔案或日誌。若帳號密碼變更，需更新服務登入設定。服務 host 使用 Windows 內建 .NET Framework 編譯；更新 host 時先移除再安裝。
- **Linux** 使用 `systemd --user`。安裝後，確認沒有其他 bridge 使用同一份設定檔，再執行 `service start`。若已手動啟動 bridge，請參閱下方的切換步驟。若需在登入前或登出後持續運行，可用 `loginctl enable-linger <使用者>` 啟用 lingering。用 `journalctl --user -u 'codeaw-bridge-*'` 查看日誌。
- **macOS**：使用使用者的 LaunchAgent，登入時啟動；安裝後可執行 `service start` 立即啟動。

Windows 服務在沒有登入桌面時也能運行。登入後執行 `codeaw-bridge tray` 或啟用登入系統匣，就能管理同一個服務中的 bridge；系統匣從登入桌面啟動，符合 Windows 的[服務與互動桌面分離機制](https://learn.microsoft.com/en-us/windows/win32/services/interactive-services)。

背景程序、Windows 服務與 macOS LaunchAgent 的紀錄寫在設定檔旁的 `bridge.log`（預設 `~/.codeaw/bridge.log`）；系統匣錯誤寫在 `desktop.log`，登入啟動錯誤寫在 `desktop-launch.log`。`bridge.log` 超過 5 MiB 時在下次背景／Windows 服務啟動前保留一份 `.1` 備份。各 agent 的 stderr 寫在 `~/.codeaw/data/logs/`。

#### 修復 Linux 的 `WorkingDirectory` 錯誤

若 systemd 回報 `WorkingDirectory= path is not absolute`，請先更新到含修正的 bridge，再以原使用者執行下列指令。若使用自訂設定檔，以下每個指令都要加上相同的 `--config "/完整路徑/config.yaml"`。

```sh
codeaw-bridge service install
codeaw-bridge status
codeaw-bridge service status
```

`service install` 會重寫這份設定檔對應的 `~/.config/systemd/user/codeaw-bridge-*.service`，自動執行 `systemctl --user daemon-reload` 並啟用服務。這一步不會停止或啟動 bridge。單獨執行 `service restart` 不會重寫舊檔。

- 若 bridge 已停止，執行 `codeaw-bridge service start`，再用 `codeaw-bridge service status` 確認服務正在運行。
- 若 `status` 的 PID 與服務的 `Main PID` 相同，表示 systemd 已接管，無需切換。
- 若 `status` 顯示 bridge 正在運行，但服務未運行，請確認是否已手動啟動前景或背景程序。同一份設定檔只能由一個 bridge 使用，同時啟動服務會出現 `Bridge is already running for this config`。

**停止手動啟動的 bridge 可能中斷執行中或排隊中的回合。** 若要改由 systemd 管理，請等所有回合完成，確認可以中斷連線後，再從主機終端機執行以下指令。

```sh
codeaw-bridge stop && codeaw-bridge service start
codeaw-bridge service status
```

### （選用）HTTPS／wss

原生 App 預設直接走 `ws://100.x.y.z:7860`，WireGuard 已經加密。也可以執行 `tailscale serve --bg 7860`，再把 App 的網址改成 `wss://<電腦>.<tailnet>.ts.net/acp`。Web 使用同一個 HTTPS 網址，頁面、API 與 WebSocket 都由 bridge 提供。

## 2. 手機端（App）

Android 使用下列 APK 安裝方式。iPhone／iPad（iOS 13+）可從 nightly 下載 `codeaw-ios-unsigned.ipa`，以自己的簽署／側載工具重新簽署後安裝。Unsigned IPA 沒有 Apple 簽章或 provisioning profile，無法直接點開安裝，也不是 App Store／TestFlight 發行包。

App「設定 → 更新」選擇 **LCSign** 時會開啟 `loadcontroller://import?url=<percent-encoded HTTPS IPA URL>`，直接讓 LCSign 下載並匯入 IPA，無須先在 Safari 下載再手動分享。此格式已由 [LCSign 官方安裝包](https://www.sign.lc/install) 的 URL scheme 與繁體中文說明確認。匯入後仍需在 LCSign 的「專案／檔案」頁面用原本的憑證與 bundle identifier 簽名並安裝，以保留資料；scheme 不會自動簽名。若未安裝 LCSign 或無法開啟，App 會提供瀏覽器下載備援。

手機 App 啟動時自動檢查所選頻道，回到前景時最多每 15 分鐘再檢查一次。bridge 自動更新時，手機會另外顯示「Bridge 更新中」及下載進度；更新完成後會自動重新連線。手機 App 本身仍可從設定頁手動更新。iOS 可選 LCSign、AltStore、SideStore、LiveContainer、瀏覽器下載，或「自訂安裝工具」並貼上工具提供的 URL Scheme，例如 `mysigner://import?url={url}`；`{url}` 會代入編碼後的 IPA 下載網址，設定會保留。憑證側載仍由你自己的工具簽署並安裝。

1. 安裝 Tailscale App，並登入同一個 tailnet。
2. 安裝 codeaw App：[nightly release](https://github.com/AvianJay/codeaw/releases/tag/nightly) 的 `codeaw-arm64-v8a.apk` 或 `codeaw-universal.apk`（或用 `cd app && flutter build apk --release --target-platform=android-arm64` 自己建置）。
3. 在電腦上執行 `codeaw-bridge pair`，用 App 的「掃描 QR code」掃終端機上的 QR。也可以手動輸入網址與配對碼；配對碼 5 分鐘內有效，只能用一次。

使用小提示：

- 回合進行中還可以繼續輸入。agent 支援插話（新版 Claude／Codex）時，訊息會直接插進目前的回合；不支援時（Kimi）會排在目前回合之後。長按送出鍵＝一律排隊。
- 對話底部會顯示思考、回覆或工具執行狀態，以及這一輪已處理多久（包含等待批准／回覆的時間）。重新連線後會接續計時，下一輪開始時歸零。Codex 及任何代理（如 Oh My Pi）使用 GPT 模型時，思考以 Markdown 摘要顯示：進行中顯示最新標題，完成後收進該回合的「思考摘要」。
- `≈ TPS` 是思考與回覆文字的平均生成速度，只計算連續輸出的時間。等待第一段文字、執行工具、等待批准或停頓超過 2 秒，都不會拉低數字。若回覆一次送完，無法估算速度，就只顯示耗時。
- 輸入框上方的 chip 可以切換模式、模型與推理強度。Claude 的「Manual」模式會在每個危險操作前詢問；`dontAsk` 會直接拒絕沒有預先允許的工具。
- 右上角可以瀏覽專案檔案，或查看 git 變更與 diff。
- 「從電腦重新載入歷史」：如果你在終端機上又繼續聊了同一個 session，用這個重新同步。

### CLI Proxy API 用量

從首頁的用量圖示或「設定 → CPA 用量」開啟「用量與額度」，按「連接 CPA」填入 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 的網址與 **Management Key**。這是 CPA 管理金鑰，不是模型呼叫用的 API key。網址可填伺服器根目錄（例如 `http://127.0.0.1:8317`）、`management.html`、反向代理前綴，或明確的 `/v0/management`、`/v8/management`；根目錄預設使用仍受支援的 v0 API。新版會把設定保存在 bridge 的私有資料目錄，舊版 bridge 才使用目前裝置的加密儲存；Web 版請只在可信任的瀏覽器使用。

由**已配對的 Windows bridge**連到 CPA，因此 `127.0.0.1` 指的是電腦，不是 iPhone；CPA 不必為手機額外開放 CORS。若 CPA 在其他電腦，需允許 bridge 存取其管理 API，依 [CPA 管理 API 文件](https://help.router-for.me/management/api) 設定遠端管理權限，並使用 HTTPS 或可信任的私有網路。新版會由 bridge 保存 Management Key 並直接作為認證送到你指定的 CPA，不回傳給 App 或寫入一般日誌。

帳號以精簡列表顯示 Codex、Claude、Grok、Antigravity 等類型、方案、剩餘百分比與本地時間的重置倒數。Codex／Claude 可顯示 5 小時、每週及服務商提供的其他視窗；Grok 顯示其每週 credits／每月額度，Antigravity 顯示模型群組。可搜尋、依類型篩選、下拉或逐帳號重新整理，也可以將不想納入統計的帳號設為忽略；忽略設定保存在目前裝置。剩餘重置次數只顯示 Codex 回傳的實際可用 reset credits，不以週內時間估算；重置時間已到也需重新整理確認額度。API key 帳號或其他服務商未提供配額時會顯示未知／不支援，不會假設 100%。

用量頁頂部保留各類型的「一週／5小時」平均額度，分別計算、不混合 Codex／Claude／AGY。各帳號等權，例如三個 Codex 帳號剩餘 97%、23%、20%，平均顯示 46.7%；未知、失敗、停用、不可用或已忽略帳號不納入，零額度仍納入。AGY 先平均帳號內相同週期的模型群組，再平均帳號；Codex review 和 Claude 特定模型額度不混入主要額度。搜尋與篩選不改變平均。

設定 CPA 後，聊天標題旁也會顯示目前代理對應的精簡額度條；代理本身沒有對應類型（如 Oh My Pi）時，改依目前模型名稱判斷：GPT／Codex→Codex、Claude→Claude、Gemini→Antigravity、Grok→Grok。額度條只標「一週／5小時」及一位小數百分比；點擊可查看用量頁。供應商未回傳的視窗會隱藏，帳號詳情仍可查看錯誤／不支援原因。剩餘 ≥50% 為綠色、20–49.9% 為黃色、<20% 為紅色。手機狹窄版面將部分操作移到選單，保留聊天標題及額度條。App 在前景每 30 秒查詢一次，回到前景或重新連線立即更新；聊天與用量頁共用資料及計時器，正在查詢時不重疊發送，背景暫停。每輪會等全部帳號查詢及平均計算完成後一次更新，期間保留上一輪數值；一般失敗帳號在完成時標示未知並排除，限流則保留上次成功額度並標示，不逐帳號改動平均額度條。

CPA 額度畫面每 30 秒更新；bridge 會合併多台裝置的重複查詢，並在已保存 CPA 設定時即使沒有 App 連線也持續輪詢。Claude 的實際額度查詢至少間隔五分鐘，同類帳號會錯開查詢，方案資料最多每小時查一次。遇到 HTTP 429 會遵守 `Retry-After` 或漸增冷卻時間，手動刷新也不會繞過限流；有上次成功資料時保留額度並以 `*` 標示，帳號詳情顯示上次成功及預計重試時間。若聊天因額度錯誤中斷，bridge 偵測到相同供應商額度恢復後會自動送出「繼續」；手動送出其他訊息會取消這次自動接續。錯誤訊息若註明等待時間（例如 `retry after 1h58m34s`），會等到該時間過後才接續：模型指定單一帳號時，其他帳號還有額度不代表這個聊天可用。自動接續若再次遇到限額，下一次會延後 15 分鐘，逐次加倍至最多 2 小時。這些數字是先前查詢結果，不能當作目前仍可用的保證。

用量查詢只讀取管理端帳號清單及固定的服務商用量／方案介面，不下載認證檔、不回傳服務商 token、不呼叫模型，也不兌換 reset credits。金鑰可在「CPA 連線設定」移除。App 另提供「設定 → 外觀」的跟隨系統／淺色／深色選擇。

### 推播（App 沒開時）

iOS 16.2+ 另提供「設定 → 即時動態」：鎖定畫面與 Dynamic Island 可顯示聊天標題、專案、執行時間、目前指令及精簡工作摘要，點擊回到該聊天。計時由 iOS 持續顯示。「背景持續更新」預設開啟：AI 工作期間 App 離開畫面後仍留在背景保持連線，工作結束就停止；強制關閉 App 後無效。這個方式維持不住時，可改開「用定位服務保持連線」（座標不儲存、不傳送，會顯示定位指示）。有相符推播簽名及 bridge 金鑰時，也可由 Apple APNs 更新。會追蹤所有執行中的聊天，支援多個即時動態，數量與動態島顯示由 iOS 決定。兩分鐘未同步會顯示「更新已暫停」，計時照常；回到 App 立即刷新。安裝時必須保留 Widget extension；[詳細設定、限制與測試](docs/live-activities.md)。聊天往上捲動時也會出現「捲到最底」按鈕。

`codeaw-bridge init` 會產生一個隨機的 ntfy topic。在手機安裝 [ntfy](https://ntfy.sh)，然後在 App 的「設定 → 推播通知」點「在 ntfy App 訂閱」。之後當**沒有任何裝置連著**、而 agent 需要批准或已經做完時，就會收到推播，點一下會直接打開那個對話。

推播內容預設只有「Claude Code 需要你的批准／已完成」，不會帶出對話內容（ntfy.sh 是公開的中繼伺服器）。要顯示 session 標題，請設定 `includeDetails: true`，或在 tailnet 內自架 ntfy。

App 在背景但仍保持連線時，則由 App 自己跳本機通知。

### 背景即時進度

Android 在「設定 → 背景進度」開啟後，切到背景時以 Nicko 的常駐進度通知保持 bridge 連線，顯示目前工具／思考／回覆、計畫完成度、聊天標題與已執行時間，點一下回到對話。Android 16 起可成為系統「即時更新」。追蹤切到背景時正在看的對話，或唯一正在執行的對話；回到 App 或排隊工作全部結束時移除。通知與 Android 16 即時更新需在系統設定允許；系統與電池政策仍可能限制背景服務。

iOS 保留多對話 Live Activities：App 回前景／重連會立即刷新，也可選用上述背景定位模式；iOS 仍可能暫停或終止 App，鎖屏更新是否持續需要實機確認。啟動先載入已保存的聊天，再恢復即時動態；原生服務延遲不阻擋首頁。手機聊天頁固定有返回按鈕，直接從即時動態、通知或重開路由進入時也能回到對話列表。側載需保留 `CodeawLiveActivity.appex`。詳見 [iOS Live Activities](docs/live-activities.md)。

## 開發

### Web（手機與電腦）

Nightly 的 bridge 安裝包與可攜式壓縮檔已附上 `web/`。可攜式版解壓縮時請保留執行檔旁的 `web/` 資料夾；另外提供 `codeaw-web.tar.gz`。

1. 啟動 bridge，執行 `tailscale serve --bg 7860`（自訂 port 請改成實際值）。
2. 在已連上同一個 tailnet 的手機或電腦，用瀏覽器開啟 Tailscale 顯示的 `https://<電腦>.<tailnet>.ts.net/`。
3. 在電腦執行 `codeaw-bridge pair`，把配對碼輸入網頁。Bridge 網址會自動填入；HTTPS 下也能掃描原生 App 使用的配對 QR code。
4. iPhone／iPad 可在 Safari 選「加入主畫面」。Android、Windows、macOS 和 Linux 也可直接使用瀏覽器。

Web 的配對保存在目前瀏覽器與 origin；相機與加密儲存需要 HTTPS（本機開發可用 `http://localhost:7860`）。頁面可公開載入，但 session、檔案與終端機仍需有效的裝置 token。瀏覽器不使用原生 App 的本機通知；在背景或關閉頁面時，通知仍透過 bridge 的 ntfy 設定傳送。

從原始碼建置並由 bridge 提供頁面：

```powershell
cd bridge
npm install
npm run build:web   # 需要 Flutter；產生 app/build/web 並複製到 bridge/dist/web
npm run build
npm start -- start
```

在對應架構的 macOS 或 glibc Linux 主機執行 `npm run build:bin -- --desktop-app` 可一起建置並打包 Flutter 桌面用戶端。macOS 需要 Xcode 和 CocoaPods，Linux 需要 clang、CMake、Ninja、pkg-config、GTK 3 與 libsecret 開發套件。選單只在開啟 App 時啟動 Flutter，配對資料透過匿名管線傳入。

`npm run build:bin` 會把已建置的 `dist/web` 複製到執行檔旁；若也要打包 Web，請先執行 `npm run build:web`。開發時 `npm run dev -- start` 也能直接使用 `app/build/web`。

### Nightly 建置

GitHub Actions 的 [Build nightly](.github/workflows/build.yml) 會在 `master` push、每日台灣時間 02:00，或手動執行時建置。所有建置成功後，首次建立 `nightly` prerelease，之後只移動同一個 tag 並更新同一個 release、附件及 `SHA256SUMS`。

在 repository 的 Actions secrets 設定 `KEYSTORE_BASE64`（keystore 的 Base64）、`KEYSTORE_ALIAS`、`KEYSTORE_PASSWORD`。密碼同時用於 keystore 與 key；CI 缺少任何一項會失敗。Android 會產出已簽章的 universal APK、三個 ABI APK 與 AAB，版本編號使用 workflow run number。

Bridge 會將 `bridge/package.json` 的所有 `bin` 打包成 Windows、Linux（glibc／musl）與 macOS 的 x64／ARM64 執行檔。執行檔內含 runtime，不需另外安裝 Node 或 Bun；Tailscale 與 ACP agents 仍需另外安裝。Windows 提供 NSIS `*-setup.exe` 與可攜式 ZIP；macOS 提供 `*-setup.dmg` 與 tar.gz，Linux 提供 tar.gz，全部列入 `SHA256SUMS`。

Web 先建置，再附入所有 bridge 發行包與 Windows 安裝程式。iOS 在 macOS runner 執行 `flutter build ios --release --no-codesign`，把 `codeaw.app` 放進 `Payload/` 壓縮成 `codeaw-ios-unsigned.ipa`，不需要 Apple 簽署 secrets。本機 iOS 建置需 macOS／Xcode，也可以用相同方式打包。若用 Xcode 開發，請開啟 `app/ios/codeaw.xcworkspace`；`Runner` scheme 與 `app/ios/Runner/` 目錄為 Flutter CLI 相容性保留。

本機已安裝 Bun 1.4.2 或更新版本時，可在 `bridge` 執行 `npm run build:bin`，或用 `npm run build:bin -- --target=bun-linux-arm64` 交叉建置，輸出位於 `bridge/dist/bin`。Windows 執行檔需在 Windows 建置，才能嵌入與 Flutter App 相同的圖示；系統匣和原生視窗會使用這個圖示。本機 Android 建置若未設定 `KEYSTORE_PATH`、`KEYSTORE_ALIAS`、`KEYSTORE_PASSWORD`，會沿用 debug 簽章。

macOS 本機建置另需 Xcode Command Line Tools；先建置 web 與 standalone bridge，再執行 `npm run build:macos -- --out-dir dist/bin` 和 `npm run build:macos-installer`，產生含選單列與 web 的 `bridge/dist/installer/codeaw-bridge-macos-<架構>-setup.dmg`。CI 在對應架構的 macOS runner 建置。

建置 Windows NSIS 安裝程式另需 [NSIS 3.09+](https://nsis.sourceforge.io/Download)（建議使用最新版）；Windows 安裝 NSIS，Linux 可安裝 `nsis` 套件。預設會先建置對應的 Windows 執行檔，再產生安裝包：

```powershell
cd bridge
npm run build:installer -- --arch=x64
npm run build:installer -- --arch=arm64
# 重用已建置的 dist/bin/codeaw-bridge.exe（會檢查 PE 架構）：
npm run build:installer -- --skip-build --arch=x64
# 自訂 compiler 路徑；也可設定 MAKENSIS：
npm run build:installer -- --skip-build --makensis="C:\Program Files (x86)\NSIS\makensis.exe"
```

輸出為 `bridge/dist/installer/codeaw-bridge-windows-<架構>-setup.exe`；`--bin-dir`、`--out-dir` 可指定輸入與輸出資料夾。Nightly 會在 Windows runner 建置 x64／ARM64 執行檔與安裝包，安裝程式及移除程式也使用相同圖示。

`npm run smoke:installer` 會在 Windows 使用臨時安裝資料夾與獨立 `CODEAW_HOME`，測試靜默安裝、停止執行中的 bridge 後更新、捷徑、登入項目清理與設定保留；若目前帳號已有安裝或捷徑則拒絕覆蓋。CI 也會在 Windows runner 執行此測試，通過後才發布 nightly。

```powershell
cd bridge
npm test                 # vitest：用腳本化的假 agent，不花 token
npm run typecheck
npm run smoke            # 對本機真的 agent 做握手 / 列 session / 開 session（不送 prompt）
npm run smoke:desktop    # Windows：隔離設定渲染三個原生視窗、編譯服務 host；不安裝服務／自動啟動
npm run smoke:tray       # Windows：驗證打包版 CLI 結束後系統匣仍存活，重複啟動只有一個圖示
npm run smoke:macos      # macOS：驗證選單列存活、原生 IPC、重複啟動與重啟／停止（隔離設定）
npx tsx scripts/dev-bridge.ts --host 0.0.0.0 --port 7861   # 只有假 agent 的 bridge，方便調 UI

cd ../app
flutter test                                              # 單元測試 + 端對端測試（會自動起 dev bridge）
$env:CODEAW_SCREENSHOTS=1; flutter test --update-goldens test/screenshot_test.dart   # 主要畫面截圖 → test/screenshots/
$env:CODEAW_SCREENSHOTS=1; flutter test --update-goldens test/launch_splash_test.dart   # 啟動動畫各階段 → test/screenshots/launch_*.png
python tool/generate_icon.py   # 改 icon 幾何後重新產生 Android/iOS icon、啟動畫面圖與 lib/ui/common/codeaw_icon.dart；加 --preview <png> 輸出預覽圖（需 Pillow、numpy）
```

在 bridge 執行 `npx tsx scripts/make-fixture.ts` 會重新產生 `app/test/fixtures/replay.json`，用來檢查兩件事是否一致：完整重播（壓縮後的歷史）與逐筆事件，在 App 端歸併出來的畫面要一模一樣。

## 注意

- Anthropic 條款不允許第三方程式透過 Claude 訂閱帳號（claude.ai OAuth）轉發請求。如果你用的中轉服務是走 API key，就沒有這個問題。
- 協定是 ACP v1 加上 `_meta.codeaw` / `_codeaw/*` 擴充，所以一般的 ACP 客戶端也能連上 bridge。日後 agent 升到 ACP v2 時，會由 bridge 負責轉譯。

## 授權

Copyright (C) 2026 AvianJay

本專案以 [GNU General Public License v3.0](LICENSE)（或任何更新的版本）授權。你可以自由使用、修改、散布；散布修改後的版本時，必須同樣以 GPL-3.0 公開原始碼。
