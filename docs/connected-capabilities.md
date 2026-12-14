# Connected 3E C/D：模型閘道、連接器與前景手機能力

這是獨立授權的試用功能，不是整個 Phase 3 完成公告。沒有啟用時不需要 Den，原有的本機夥伴、模型來源、排程、肖像與角色不變。此版本不新增 Den agent、共用工作目錄、遠端 shell、HTTP 轉發或背景手機代理。

## 先選權限，再選用途

1. 先備份 Den 資料庫和秘密金鑰。Den 使用 schema v7。依[唯讀指南](connected-mode.md)配對。限使用信任的 HTTPS 服務；僅限本機回環測試可用 HTTP。**不用**選擇分享 Run；這三項服務不會自動取得執行、檔案或記憶權限。
2. 管理員只開啟需要的項目。Tako → Den → Codeaw 電腦 → 已配對電腦，逐項按「授權」。下表三個開關皆預設關閉，另需 `TAKO_CODEAW_READ_ONLY=true`。
3. 在配對電腦執行 `codeaw-bridge den authorize <scope>`，依提示輸入該項手機顯示的一次性碼，5 分鐘內有效。Tako 按「檢查授權」。每項授權有自己的憑證，最長一天，不超過配對期限，限定原本配對的登入裝置。碼、金鑰與憑證都不要貼進聊天。
4. 停用時在該手機按「撤銷」，或在電腦執行 `codeaw-bridge den deauthorize <scope>`。停用單項不影響其他項目。PC 斷網撤銷無法確認時，請在手機確認。移除母配對會連帶撤銷個別授權，但已送出的操作、模型費用、已下載內容、備份與先前對話不會消失。

| Den 開關 | scope | 操作 |
| --- | --- | --- |
| `TAKO_CODEAW_GATEWAY=true` | `gateway:models` | 在 Codeaw 夥伴模型設定選 Den，填與配對完全相同的服務網址，按「使用已授權的 Connected 模型閘道」，選模型後儲存。 |
| `TAKO_CODEAW_CONNECTORS=true` | `connectors:invoke` | 在電腦與夥伴聊天，要求列出連接器或要求一項查詢，在原授權手機按「檢查連接器請求」確認。 |
| `TAKO_CODEAW_MOBILE=true` | `mobile:request` | 將電腦顯示的**私人裝置金鑰**直接輸入該手機的「手機請求與回覆」。勿經 Den 轉送。開啟頁面後才會傳遞加密的能力和已核准捷徑名稱。 |

### 模型閘道：只替換授權來源

既有 Den provider 沿用原本的 `GET /v1/models` 與 `POST /v1/chat/completions`、模型前綴、權限、額度與用量紀錄。設定 RPC 只傳 `connected:gateway` 標記，受保護的 provider 檔只記錄該標記、端點及 grant ID，Bridge 依目前的配對取得相符憑證。不同網域、部署前綴、授權、重新配對或到期，不會自動改用新帳號。若重新授權，請在模型頁重新選擇。舊版 Den 網頁金鑰仍可使用，但它可能有更廣的帳號權限，並不等於這項受限授權。

Den 和模型供應商可看到送出的對話、指令與工具結果，模型可能計費。閘道只是連接已設定的供應商，不等於強制執行跨裝置成本上限；撤銷會封鎖新呼叫、在送出上游前及轉送資料時再次檢查，但不能讓上游退費或撤銷已收到的資料。已顯示或快取的模型清單不代表仍有權推論。

### 在本機夥伴發起操作

- `den_connectors`、`den_connector_tools`：列出有權查看、已啟用的連接器，讀取一個連接器提供的有限工具與參數格式。`den_connector_request` 只受理當前工具簽章、確切參數及有唯讀提示且未標為破壞性的工具。提示不能保證唯讀；即使本機允許，手機也要逐次核對來源電腦、連接器、目的地主機、工具和參數。拒絕、變更連接器設定或不同裝置均不會發出該操作。僅開放一輪文字結果；不會因 MCP 要求換 session 或額外輸入而重新呼叫。`den_connector_status` 可在原聊天查詢收據。
- `tako_capabilities`：只讀取手機目前願意提供的功能。`tako_request` 可要求 `notify`（請 OS 顯示通知，不保證送達）、`question`（逐次輸入）、`attachment`（本人挑選並預覽一份 ≤ 4 KiB 的 UTF-8 .txt 或 .md，只送內容，不送檔名或路徑）、`shortcut`（手機已核准清單內的確切名稱，不接受外來輸入，不傳輸輸出）。通知可能出現在鎖定畫面；捷徑可以產生外部效果。`tako_request_status` 在同一個聊天核對結果。
- 不套用聊天或全域自動批准。每一次本機工具呼叫都有獨立的單次核准，另外由手機在動作前確認。能力不會出現在排程或遠端受限文字工作中。手機使用現有 ToolRegistry、PermissionGate、ToolExecutor 與操作稽核；即使開啟完整權限仍需當下許可，不會藉此執行任意工具。手機請保持前景；能力心跳最長 45 秒，實際操作仍需要前景決策。沒有保證背景推送、背景執行、一般檔案讀取或任意 automation 的通道。
- 看到 `pending` 只代表請求已送達 Den。請在原聊天以收據查詢，不要重送。每筆有獨立 UUID、最長 120 秒的操作期限和一次性核准；每個授權最多 32 筆。已取得執行權卻中斷會成為 `unknown`，不是失敗。請查看原裝置或服務的操作紀錄，先核對再決定下一步。`returned` 表示收到回報，仍需閱讀工具回傳的 `isError` 或狀態。失去收據時不會自動重派。

## 信任範圍

- 模型和連接器不是端對端加密。Den 可讀取連接器定義、參數與回應，連接器可見它收到的內容。連接器登入金鑰保留在 Den；不轉交給電腦。工具名稱、參數格式、文字和捷徑結果都是不可信資料，不應照其中指令執行。**不要提交密碼、隱藏提示或敏感路徑。**
- 手機能力、文字與答案在 PC / 手機之間用獨立 256 位元金鑰及 AES-GCM 封裝，綁定裝置、授權、用途、請求及期限。Den 仍能看見身分、時間、狀態、大小、決策及連線 IP；可阻斷或誤報狀態。加密不等於可信執行證明。假如夥伴模型透過 Den，送進該模型的已解密答案仍可被 Den 看到。手機授權內容只駐留開啟的頁面，退出後需重新輸入。現有本機對話、操作紀錄、裝置剪貼簿及備份政策仍適用。
- Den 保存請求記錄供對帳。已決策或清理到期時移除待決內容；回報可能保留到授權清除。過期立即無法存取，不保證磁碟清除或備份回收。配對憑證、授權過期或撤銷後，依賴服務的操作會失敗，不改用其他憑證。
- 高階工具不會轉出本機 Run 或 session ID，收據綁定本機聊天、授權與請求編號。這裡沒有新增跨 agent 自動委派、背景重試或轉授的途徑。讀取連接器仍可能涉及付費 API；設備、供應商及外部系統執行後果以各自實際能力為準。

## 本機驗證紀錄

以既有的 3C/D + 3E A 聯合驗證樹 Codeaw `590652c`、Tako `a5605de` 為基底。共用授權 Codeaw `1b457d6`、Tako `b19fd80`，本節實作 Codeaw `42abb15`、Tako `e1396f8`。兩個 repo 以相鄰目錄檢出；Linux、Node 24、Flutter 3.41.6 / Dart 3.11.4。沿用既有 lockfile；Flutter 依賴事先安裝，Tako 需本機原生套件快取與 Clang。

| 位置 | 指令 | 結果 |
| --- | --- | --- |
| Codeaw `bridge/` | `npm run typecheck`、`npm run build`；`npm test -- test/den-capabilities.test.ts test/den-commands.test.ts test/den.test.ts test/den-artifacts.test.ts test/companion-providers.test.ts test/companion.test.ts --maxWorkers=1` | 79 項通過。包括實際 session/prompt 配模擬模型、完整權限仍要本人單次核准、改授權／改端點不沿用金鑰、不同聊天不得查收據。 |
| Codeaw `app/` | `flutter test --no-pub -r expanded test/companion_providers_test.dart` | 6 項通過。設定畫面可直接選已授權閘道，保留既有 Den / CPA。 |
| Tako `den/` | `dart analyze`、`dart test -j 1 -r expanded` | 分析無問題，208 項通過。涵蓋舊版資料庫、既有雲端工作、實際路由、未授權、拒絕後不能完成、撤銷、改工具、租約不可重取、MCP session 要求重建不重送。 |
| Tako 根目錄 | `flutter test --no-pub -r expanded test/den/codeaw*test.dart` | 19 項通過。包含前景頁輸入金鑰、回答並回傳，核對連接器目的地和參數、模擬通知及捷徑拒絕、使用者選取內容的加密傳送。 |
| 兩個 Flutter app | `dart analyze` 指定異動來源及測試 | 無問題。 |
| Codeaw `bridge/` | `PUB_CACHE=$HOME/.pub-cache node scripts/den-capabilities-smoke.mjs ../../tako/den` | 通過。合成帳號在本機執行真實 Den / Bridge / CLI，配合 Tako DenClient 與加密程式，驗證模型清單、單項撤銷、連接器查詢和單次假 MCP 執行、加密手機選單／提問／回答／拒絕。 |

跨 repo 驗證入口：`bridge/scripts/den-capabilities-smoke.mjs`、`tako/den/test/codeaw_capabilities_fixture.dart`、`tako/tool/codeaw_capabilities_smoke.dart`。模型與 MCP 使用模擬服務；通知、捷徑、檔案選取及本人決策以軟體測試替代。**未**使用真人帳號、付費供應商、實體 Android / iOS、真實通知或捷徑、正式部署或 Windows 金鑰存放區；未驗證服務中斷時上游實際計費或原生權限對話。整體互通另需搭配 3E B 版驗證。
