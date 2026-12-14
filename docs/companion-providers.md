# 夥伴的模型來源

在「設定 → 夥伴 → 模型」或初次開啟夥伴時選擇來源。API 由 **bridge 所在的電腦** 連接，`127.0.0.1` 指這台電腦，而非手機。Den、CPA 管理請使用 HTTPS；開發時可用本機回環位址。

- **OpenAI 相容（自訂）**：輸入 API 位址、模型 API key 和 API 格式。純網域會自動補 `/v1`；若有自訂路徑，請填完整 API base（例如 `https://host/prefix/v1`）。
- **Den**：填伺服器根網址（可含部署前綴）或 `/v1`，推薦在[另外授權模型閘道](connected-capabilities.md)後按「使用已授權的 Connected 模型閘道」。舊版可貼上你在 Den 網頁「裝置與 API 金鑰」另外建立的 API key，該金鑰可能還有一般帳號權限。使用 Chat Completions，保留 `provider/model` 完整路由。模型範圍及額度由 Den 決定。[唯讀裝置配對](connected-mode.md)本身不能使用模型，兩種方式都不會把上游供應商的 key 交給 Codeaw。
- **CLIProxyAPI（CPA）**：可沿用「用量與額度」中已儲存的管理連線。也能在這裡填入你有管理權限的端點和一次性的 Management Key；此輸入不寫入任何設定。確認畫面會列出端點。按「確認連接」才會嘗試在 CPA 新增或重用一把這台電腦專用的模型 API key，驗證後讀取模型。若無管理權限，請改用自訂端點和已有的模型 key。

輸完 key 離開欄位或按重新辨識，便會查詢 `GET <base>/models`。按模型旁的搜尋圖示搜尋；相同顯示名稱可能有不同路由。開啟既有設定時會自動查詢，保留手填值。主模型與選用的記憶整理模型都能自訂。已儲存端點的清單在 bridge 記憶體快取 10 分鐘，更新失敗時可沿用同端點、同金鑰的舊清單。清單只用來提供建議，不能保證模型支援特定功能。舊版 bridge 仍可手動設定。

儲存後才會切換夥伴的端點和預設模型。**後續回合也會把該對話的內容傳給新端點**，請只選信任的伺服器。使用既有聊天時，若曾指定的模型不在新端點上，請在聊天裡改選可用的模型。

## CPA 的寫入與重試

- 配對 App 在顯示確認後呼叫 `_codeaw/companion/provisionCpa`，帶入 `{endpoint, confirm: true, managementKey?}`。沒帶一次性管理 key 時，端點須與電腦儲存的管理端點完全相符。一般清單查詢、背景工作與 MCP 的額度工具不會新增金鑰。
- 不論管理網址是根路徑、`/v0/management` 或 `/v8/management`，新增僅使用同一站台、同一部署前綴的 `PATCH /v0/management/api-keys`。依 [CLIProxyAPI v8 的 v0 相容介面](https://github.com/router-for-me/CLIProxyAPI/blob/60c4f9a7395c20c140d244740a766158137efbae/docs/management-api-v8.md)及[清單更新實作](https://github.com/router-for-me/CLIProxyAPI/blob/60c4f9a7395c20c140d244740a766158137efbae/internal/api/handlers/management/config_lists.go)，`old` 與 `new` 皆是同一把新產生的高熵金鑰；存在時保持原值，否則附加。不下載或覆蓋整份清單，也不改用 v8 的整欄替換。若伺服器不支援上述介面，請改用自訂端點。請留意新增第一把金鑰可能讓原先免驗證的伺服器開始要求驗證。
- bridge 先保存待確認的模型金鑰，再送出請求。若寫入結果不明，伺服器可能已有金鑰；下次手動重試使用同一把，不另外產生。確認寫入後，模型請求只帶模型 key。若模型驗證失敗，重試只會重新驗證，不會偷偷補回已撤銷的金鑰。取消儲存或忘記額度管理連線不會刪除已建立的金鑰；若要撤銷，請在 CPA 管理介面操作。
- 新增的模型金鑰存放在 `config.yaml` 同層的 `companion-credentials/`，Unix 使用僅擁有者可讀寫的目錄與檔案，Windows 另用 CurrentUser DPAPI。設定檔只保留 `credentialRef`；舊版手寫的 `apiKey` 仍可用。請勿將私人目錄分享給其他人。

## 配對 App 介面

`_codeaw/companion/get` 和 `configure` 額外回傳 `provider`（`custom`、`den`、`cpa`）與選用的 `cpaEndpoint`，不含 key。`_codeaw/companion/models` 接受 `{provider, baseUrl, apiKey?, refresh?}`，只讀取清單，不變更使用中的設定；一般回傳 `{models, imageModels, cached?, offline?}`。`imageModels` 是依照 ID 推測的生圖候選，並非能力宣告。`provisionCpa` 成功會提供可直接傳給 `configure` 的 `provider` 與 `baseUrl`，另附模型建議，不回傳金鑰。`configure` 的 `settings.provider` 決定如何解析憑證；變更自訂或 Den 端點必須重填 key，CPA 僅允許電腦上已驗證且對應到該端點的金鑰。
