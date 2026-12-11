# ImbrokeAF 助理 Worker（第 1 期：唯讀查詢）

給 Muse 和 Claude 共用的 MCP 連接器。只能查帳，不能記帳、改帳或改預算。

- 只對 D1 `ledger_snapshot` 下 `SELECT`；不用帳本 Worker 的 `loadLedger`（那個會寫回）。
- 只認自己的 `AI_TOKEN`，完全沒有帳本 Worker 的 `INGEST_TOKEN`。沒設密語或密語少於 16 字元時一律 401。
- 算法直接引用 `../core/`（和 App 同一份）。
- 工具：`imbroke_summary`、`imbroke_transactions`、`imbroke_month_report`、`imbroke_scold`（`hourly_wage` 由 Muse 從打工薪水帳讀取後傳入）。

## 部署（Windows PowerShell）

```powershell
$env:PATH = "C:\Program Files\nodejs;$env:APPDATA\npm;$env:PATH"
cd <repo>\assistant-worker

# 1. 產生一把新的 AI 密語（隨機 40 字元），先複製起來；不要用 INGEST_TOKEN
-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})

# 2. 部署並設定密語（貼上上一步的字串）
wrangler deploy
wrangler secret put AI_TOKEN

# 3. 測試（應回 4 個工具）
curl.exe -s -X POST https://imbroke-assistant.<你的子網域>.workers.dev/mcp `
  -H "Authorization: Bearer <AI_TOKEN>" -H "Content-Type: application/json" `
  -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}'
```

## 加入連接器

- 網址：`https://imbroke-assistant.<子網域>.workers.dev/mcp`
- 能填 Authorization 標頭的地方：`Bearer <AI_TOKEN>`。
- 只能填網址的地方（例如 claude.ai 自訂連接器）：`.../mcp?token=<AI_TOKEN>`（網址會出現在連線記錄裡，所以這把密語只給 AI，隨時可用 `wrangler secret put AI_TOKEN` 換掉）。

## 開發

```
cd assistant-worker && npm install && npm test && npm run typecheck
```
