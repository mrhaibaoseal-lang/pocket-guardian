# ImbrokeAF 助理 Worker（第 1～3 期）

給 Muse 和 Claude 共用的 MCP 連接器。帳本永遠只讀；AI 唯一能做的「寫」是把帳送進收件匣：口頭記帳等你在 App 按確認才入帳；對帳補的（`source=reconcile`、銀行帳戶）在 App 打開時自動入帳，前後一天已有同金額的才要你確認（2026-12-22 起）。

## 安全設計

- 帳本（D1 `ledger_snapshot`）只下 `SELECT`，不用帳本 Worker 的 `loadLedger`（那個會寫回）。
- 唯一會寫的表是自己的 `ai_inbox`（程式測試會檢查所有寫入 SQL 都只碰這張表）。
- 兩把**各自獨立、都不是 `INGEST_TOKEN`** 的新密語，沒設、少於 16 字元、或兩把一樣就一律 401：
  - `AI_TOKEN`：只能呼叫 `/mcp`。
  - `APP_TOKEN`：只能呼叫 `/app/*`（App 讀待確認、回報結果）。
- 沒有任何改帳、刪帳、調預算的工具。同樣內容 10 分鐘內重送會被忽略；待確認最多 100 筆。

## 工具

| 工具 | 說明 |
| --- | --- |
| `imbroke_summary` | 餘額、今天還能花、每日額度、這期已花與預算使用率、安全底線、未來 2 個月固定扣款、`alerts`（扣款前 2 天／當天、預算 90%、今天超支） |
| `imbroke_transactions` | 依日期、分類、帳戶、種類查逐筆 |
| `imbroke_month_report` | 月報：分類、前 5 大、比上月、小額次數、異常 |
| `imbroke_scold` | 罵醒我試算；`hourly_wage` 由 Muse 讀打工薪水帳後傳入 |
| `imbroke_reconcile` | 對帳（唯讀）：銀行明細（`notice_text` 直接給每日帳務通知信件內文，或給 `bank_rows`）vs 帳本，回傳漏記與多記 |
| `imbroke_propose` | 送待確認的帳到 App 收件匣 |
| `imbroke_inbox_status` / `imbroke_cancel` | 查看／取消還沒確認的待確認帳 |

## 部署（Windows PowerShell）

```powershell
$env:PATH = "C:\Program Files\nodejs;$env:APPDATA\npm;$env:PATH"
cd <repo>\assistant-worker

# 1. 產生兩把不同的新密語（各執行一次，分別複製起來）
-join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | % {[char]$_})

# 2. 部署並設定密語（第 6 步之前都不會有任何東西能連進來）
wrangler deploy
wrangler secret put AI_TOKEN
wrangler secret put APP_TOKEN

# 3. 測試（沒帶密語要 401；帶 AI_TOKEN 應回 8 個工具）
curl.exe -s -X POST https://imbroke-assistant.<子網域>.workers.dev/mcp `
  -H "Authorization: Bearer <AI_TOKEN>" -H "Content-Type: application/json" `
  -d '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}'
```

## 加入連接器

- 網址：`https://imbroke-assistant.<子網域>.workers.dev/mcp`
- 能填標頭的地方：`Authorization: Bearer <AI_TOKEN>`。
- 只能填網址的地方（claude.ai 自訂連接器）：`.../mcp?token=<AI_TOKEN>`（網址可能出現在連線記錄，所以這把密語只給 AI，隨時可用 `wrangler secret put AI_TOKEN` 換掉）。

## App 設定

裝好新版 IPA 後：設定 → 雲端同步 → 「AI 助理」填助理網址與 `APP_TOKEN`。填了之後，AI 送來的待確認帳會出現在總覽（每 20 秒與回到前景時更新）。

## Muse 例行工作（建議提示詞）

**每天早上**
> 呼叫 imbroke_summary。若 `alerts` 不是空的，用一兩句話提醒我（扣款前 2 天與當天各一次、預算用到 90%、今天超支）。沒有 alerts 就不要打擾我。

**買東西前**
> 我問「能不能買 X、$Y」時：先用打工薪水帳（shiftpay_read）讀我的時薪，再呼叫 imbroke_scold（item、price、hourly_wage）。把判定、要打工幾小時、買了之後每天剩多少告訴我。

**口頭記帳**
> 我說「剛花 80 買便當」：帳戶、時間、分類由你判斷，我沒提到才用現金、現在。呼叫 imbroke_propose，並告訴我「已送到 App，請按確認」。

**每天對帳（第 3 期）**——讀信由 Muse（或你的 Claude）用 Gmail 連接器負責，助理 Worker 不碰信箱、也不保存信件內文。
> 每天早上用 Gmail 找前一天寄來的「玉山網路銀行每日帳務訊息通知」（寄件人 service@info.esunbank.com；只有有帳務變動的日子才會寄，沒有信就跳過）。把信件內文原樣傳給 imbroke_reconcile 的 notice_text（一封信只傳一次）。把「銀行有、帳本沒有」列給我看；回報裡若有 noticeParse.warnings 也要告訴我。確定漏記的用 imbroke_propose（source=reconcile）送出，App 會自動入帳；不確定的先問我。不要保存任何信件內容。

信件格式（已由使用者的助理確認）：`謹通知 您有 N 筆帳務通知，明細如下：` ＋ 表格 `類別｜通知訊息｜帳號｜日期｜幣別/金額｜備註`；「帳務異動-轉出」含 ATM 提款、繳費、轉帳、消費扣款，「帳務異動-轉入」含存款、收款、薪資；有逐筆明細但只有日期、沒有時間。解析出的筆數和信裡的「您有 N 筆」不符時會警告。補記時間預設該日中午，確認卡上你可以改。

## 按鈕：從聊天直接打開 App 的待確認

App 認得 `imbrokeaf://pending`：點了會開到總覽的「AI 送來 N 筆待確認」區，並先拉一次收件匣。連結只負責導航，不帶密語也不帶資料，不會自動確認、入帳或刪除。不認得或格式不對的連結只會開首頁。

**Muse／Claude 的按鈕建議（文字與連結）**

| 時機 | 按鈕文字 | 連結 |
| --- | --- | --- |
| 剛用 `imbroke_propose` 送出之後 | `📥 到 ImbrokeAF 確認` | `imbrokeaf://pending` |
| 送出 3 筆以上 | `📥 確認 N 筆（ImbrokeAF）` | `imbrokeaf://pending`（數字寫在文字，連結不帶資料） |
| 對帳列出漏記、你同意補記後 | `📥 去 App 確認補記` | `imbrokeaf://pending` |
| 每天早上提醒有待確認 | `⏰ 還有待確認的帳` | `imbrokeaf://pending` |

Markdown 寫法：`[📥 到 ImbrokeAF 確認](imbrokeaf://pending)`。按鈕文字請簡短、一個動作、不要寫「已入帳」，因為點了只是打開 App，還要在 App 裡按確認。

注意：有些聊天介面只允許 https 連結，點自訂 scheme 可能沒反應。Muse 確定能做按鈕時直接用上面的連結；claude.ai 若不能點，可以退而求其次回覆文字「打開 App → 總覽 → AI 送來待確認」。


## Bark 推播（待確認的帳）

- `imbroke_propose` 送進至少一筆新的待確認，就推一則到 iPhone：大標題 ImbrokeAF、副標題「AI 送來 N 筆待確認」、內容列前 3 筆（品項＋金額），點了打開 `imbrokeaf://pending`。同一次呼叫合併成一則；重複（10 分鐘內同內容被忽略）的不推。工具回傳多一個 `push` 欄位。
- 每小時排程（`[triggers] crons`）：放了 12～36 小時還沒處理的，合併成一則「還有 N 筆帳沒確認」催一次。同一筆只催一次；台灣 0–8 點不催。
- 推播統一交給金魚腦 Worker `lazytodo-muse` 的 `PushHub`（service binding `PUSH`），Bark 金鑰與加密都只在那邊，**這支 Worker 不存任何 Bark 金鑰**。沒綁或推失敗都不影響送待確認。
- 防重複紀錄表 `imbroke_push_log`（只存 `new:<id>`／`remind:<id>`、時間、成功與否，不存金額品項）。帳本照樣只 SELECT。
- 測試：叫 Claude／Muse「幫我記一筆 1 元測試推播」→ 應該跳通知 → 點通知打開待確認 → 在 App 按拒絕即可。

## 開發

```
cd assistant-worker && npm install && npm test && npm run typecheck
```
