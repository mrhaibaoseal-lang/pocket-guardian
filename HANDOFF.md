# HANDOFF.md — 跨工具／跨模型交接紀錄

> **最後更新時間**：2026-12-22 (UTC+8)
> **最後更新 Agent**：Claude Code（Opus 5.6）— 全 App 檢查修正（分支 claude/project-thread-m3mlvz，待合併＋帳本 Worker 部署）
> **專案路徑**：`C:\Users\mrhai\.gemini\antigravity\scratch\smart-ledger`
> **Git 分支與最新狀態**：`main`（已同步寫入主工作區並推送 `origin/main` 觸發 IPA 打包）
> **Cloudflare Worker 線上版本**：`6d29b908-1c02-4412-9192-4f381c12bdca`（2026-12-22 部署，提交 9956a98，含 PR #11～#14）。前版可 Rollback ID：`2600a816-b3f6-44b6-a35f-272b95862d8d`（2026-12-11，含漏帳修正）。更早：`https://pocket-guardian-api.mr-haibaoseal.workers.dev` (Version ID: `4cffd974-ab18-43bf-b6b4-09933f8f1385`，2026-11-22 部署，含 `4c0fdd1` 校正修正與 `e7c72a9` 手續費；前版可 Rollback ID: `e1c0f72e-03fd-498e-af07-849dab5ef446`)
> **最新無簽名 IPA 位置（v3.3.0+ 底部字卡上下滑動跟手關閉修復 ＋ 固定扣款預留刪除不復活／防當月回溯扣款版，GitHub Actions Run ID: 41202906351，11.10 MB）**：
> - `C:\Users\mrhai\Downloads\PocketGuardian-SideStore.ipa`
> - `C:\Users\mrhai\.gemini\antigravity\scratch\smart-ledger\PocketGuardian-SideStore.ipa`
> - `C:\Users\mrhai\.cline\worktrees\40249\smart-ledger\PocketGuardian-SideStore.ipa`

---

## 2026-12-22：記帳通知改由 App 自己發（點了直接開 App）

- 使用者嫌 Bark 通知點了要先開 Bark。「智慧入帳」捷徑的「頂部通知樣式」預設改成 iOS 原生橫幅（沒記到也會跳），App 開啟時先要通知權限（背景捷徑跳不出授權視窗）。
- Bark 保留：每日對帳（使用者指定）和其他雲端推播，App 是 Feather 簽名沒有 APNs。
- 待實機確認：Swift 只在 main 打包時編譯；捷徑自動化是否仍同時跳字卡。

---

## 2026-12-27：對帳工具不再漏看轉帳

- `imbroke_reconcile`：備註是遮罩人名或銀行名的轉帳，不再配到同金額的刷卡（12/26 轉出 200 曾被 12/24 刷卡 200 蓋掉）；使用者在 App 按「對帳」產生的餘額校正，同金額且在 7 天內就算已補過。
- 只改助理 Worker，合併後自動部署，不用更新 App。
- 仍待：使用者的「金額異動」捷徑自動化還沒送過任何通知進來（12/25、12/26 共 4 筆轉帳都沒收到）。

---

## 2026-12-22：對帳補的帳自動入帳

- 使用者決定：對帳查到的漏記和差額不用再按確認。App 讀收件匣時，`source=reconcile`＋銀行帳戶的直接入帳（`core/aiInbox.ts` `canAutoBook`），備註標「對帳自動補」，刪得掉。口頭記帳照舊要確認。
- 前後一天已有同金額的帳（含已刪除、含 AI 補的）就不自動記，留在待確認。2026-12-22 18:30 前送來的也仍要手動確認（`AUTO_BOOK_SINCE`）。
- 入帳發生在 App 打開時，不是在雲端；助理 Worker 對帳本仍然只讀。
- 帳本 Worker 已於 2026-12-22 部署。2026-12-22 使用者的玉山實際餘額 793，帳本銀行也是 793，完全對上。
- 下一步：等第一則真的「金額異動」推播，查 D1 的收訊紀錄看文字是否和推測一樣（使用者要先加捷徑自動化）。

---

## 2026-12-22：玉山擋截圖 → 改用「帳戶金額異動」推播記轉帳（PR #12 已合併，帳本 Worker 已部署）

- **原因**：玉山 App 5.0.5 起，轉帳成功頁截圖只剩標題和按鈕，讀不到金額。玉山「帳務金額異動通知」推播當下就會跳，但鎖定畫面只有標題 `台幣帳戶金額異動～提台幣200元`，沒有摘要。
- **要做的事**：① 合併 PR；② 在 `cloudflare-worker/` 執行 `wrangler deploy`（2026-12-22 查線上版本，**連 PR #11 都還沒部署**，這次一起上）；③ iPhone 捷徑新增自動化：收到玉山銀行通知、內容包含「金額異動」→「智慧入帳」，輸入選「通知」。
- **規則（`core/`）**：沒有摘要的「提」→ 13:00～13:25 是刷卡請款整批入帳（實測 13:07～13:14），略過；其他時間記轉帳。和 1～10 天前的刷卡同金額時不自動記，留在收訊紀錄讓使用者判斷（手機離線時請款通知會晚到）。30 分鐘內有同金額 ATM 紀錄就略過；通知先到、之後才記 ATM，會換掉那筆轉帳（`addAtm`）。日期的 en dash（2026–12–20）也看得懂。
- **對帳（助理 Worker，合併後自動部署）**：`imbroke_reconcile` 多回 `amountDiffs`，處理海外刷卡（授權約為實扣 1.05 倍，另有「DB 卡」小額手續費）、退刷、捷運先授權 1 元；刷卡配對放寬到 10 天。
- **限制**：3 分鐘內兩筆同金額轉帳只會記一筆；一點多那 25 分鐘內的轉帳不會即時記，兩者都靠每日對帳補。推播實際文字是從刷卡推播的格式推測，還沒有實機樣本。
- **驗證**：`vitest` 130 項通過，`tsc` 只有 `assistant-worker/vitest.config.ts` 一個原本就有的錯誤。沒有實機驗證。

---

## 2026-12-22：全 App 檢查後的修正（已合併、已部署）

- **要做的兩件事**：① 合併 PR → 打包 IPA；② 在 `cloudflare-worker/` 執行 `wrangler deploy`（不會自動部署）。先後都可以，新舊版互相相容。跨年日期要兩邊都更新，**趕在 2027-01-01 前**。助理 Worker 用同一份 `core/`，合併後會自動部署。
- **核心（`core/`）**：沒年份的日期若落在未來就算去年；$2,026 舊補丁只套用到 2026-11-10 以前；合併時手機會拿到雲端補上的店名／來源（在手機拆開的不受影響）；刪除還款會恢復欠款（結清紀錄標 `voidedAt`，不刪，因為合併時以結清筆數多的為準）；自動入帳的固定扣款遇到通知併成一筆；超支顯示負數；罵醒我改用預算算每日額度；驗證碼原文清掉、帳號只留末五碼；轉帳畫面沒拍到金額會明講。
- **帳本 Worker**：寫入改成「讀到的版本沒變才寫，變了就重讀重做」（版本＝`updated_at`）；JSON 壞掉回 500、不再用空帳本覆蓋；`GET /api/state?since=<版本>` 沒變動只回 `unchanged`；`PUT` 的 `replace` 可帶 `ifVersion`，版本不同回 409；空白手機的一般上傳不會再清空雲端。
- **App（`useLedger.tsx`）**：所有修改都從 `dataRef.current` 開始（修 AA 拆帳連續寫入互蓋）；`POCKET_GUARDIAN_CLOUD_LINKED_V1` 記錄這支手機有沒有和雲端合併過，沒有之前不上傳、第一次合併以雲端設定為底；換日重算；回收桶超過 7 天自動永久刪除。
- **Swift**：捷徑把 Worker 的 `merged`／`discarded_otp` 對應到正確的橫幅；小工具記帳只有雲端確認才顯示成功。**Swift 沒有在本機編譯，要看 CI。**
- **驗證**：`tsc`、`vitest`（App 98 項、助理 24 項）通過；用網頁版搭配真的 Worker 程式跑過 AA 離線、重裝、午夜、超支。沒有 iPhone 實機驗證。

---

## 2026-12-19：修「雲端連線失敗」橫幅與小工具假裝有更新

- **原因**：點小工具（myledger:// 深連結）冷啟動 App 時，`handleDeepLink` 馬上呼叫 `syncFromCloud`，那時 AsyncStorage 還沒讀完，`metaRef` 的 X-Ingest-Token 是空的 → Worker 回 401 → 紅色橫幅。接著背景同步（讀完存檔後）其實成功，所以雲端 updated_at 會跟截圖同一分鐘。另外讀完存檔時 `metaRef` 是在 setMeta 的 updater 裡才設，React 可能晚跑，第一次背景同步也可能沒帶密語。
- **小工具**：底下「HH:mm 更新」用的是 timeline 時間，不是真的抓到資料的時間，所以抓失敗也看起來像剛更新；App 打開、同步成功但沒有新帳時也不會叫小工具重畫。
- **修法**（`src/store/useLedger.tsx`、`targets/widget/PocketGuardianWidget.swift`）：同步先等存檔讀完（hydration gate）；`metaRef` 直接設；同步成功就 `reloadWidgets()`；橫幅改成說出原因（401 密語／HTTP 碼／逾時／網路）；小工具顯示真正抓到資料的時間，超過 30 分鐘顯示「⚠︎ 停在 HH:mm」；小工具請求逾時 8→15 秒。
- **沒動**：Worker、D1 資料。D1 帳本約 200KB（193 筆交易、120 個事件），之後若出現「逾時」或「回應錯誤 1102/503」再看 Worker CPU。

---

## 2026-12-12：AI 待確認帳 Bark 推播（助理 Worker 2.1.0）

- **只改 `assistant-worker/`**（不重打包 IPA；workflow 的 paths-ignore 排除這個資料夾），沒動 App、帳本 Worker、帳本資料。
- `src/push.ts`：`imbroke_propose` 送進新的待確認 → 推一則（app＝`imbroke`、open＝`imbrokeaf://pending`、Bark id `imbroke-pending` 新的蓋舊的）；每小時排程把放了 12～36 小時還沒處理的合併催一次（同一筆只催一次、台灣 0–8 點不催）。格式照打工薪水帳 shiftpay-bridge 1.1.0。
- 推播經 service binding `PUSH` → 金魚腦 `lazytodo-muse` 的 `PushHub`（一律加密）。Bark 金鑰只在 lazytodo-muse，這裡沒有任何金鑰。
- 新表 `imbroke_push_log`（防重複）。原始碼測試改成「寫入 SQL 只碰 ai_inbox／imbroke_push_log」。
- 部署：Cloudflare Workers Builds（`imbroke-assistant`）合併到 main 就自動部署。
- 測試推播：叫 Claude／Muse 用 `imbroke_propose` 送一筆 1 元測試 → iPhone 跳「ImbrokeAF｜AI 送來 1 筆待確認」→ 點了到待確認 → 按拒絕。工具回傳 `push.sent=true` 代表 PushHub 已收下。
- **其他值得推、但這次沒做的**（見 `/mnt/project-files/plans/Bark推播-ImbrokeAF規劃.md`）：每日對帳摘要、固定扣款前 2 天／當天、預算 90%／今天超支、捷徑自動記帳停擺警告、週報／月報。

---

## 2026-12-11：深連結 imbrokeaf://pending（待審）

- `app.json` 的 scheme 改成 `["myledger", "imbrokeaf"]`（保留原本給小工具用的 myledger）。
- `core/deeplink.ts` 的 `parseImbrokeLink` 只認 `imbrokeaf://pending`（忽略大小寫、斜線、查詢字串）；其他都是 null → 只開首頁，不丟錯。
- `App.tsx` 的 `handleDeepLink`：切到總覽、關掉彈窗、等存檔讀完（`ready`）再拉一次收件匣；`DashboardScreen` 捲到「AI 送來 N 筆待確認」區。冷啟動只讀一次 `getInitialURL`，同一連結 1.5 秒內重複只算一次。不帶 token／資料，不會確認、入帳或刪除。沿用既有 RN `Linking`（和 myledger 同一套），沒有新增 expo-linking 這個原生套件。
- 不做推播。按鈕文字與連結建議在 `assistant-worker/README.md`。

---

## 2026-12-11：修設定頁欄位重開後顯示空白（待合併／重新打包）

- **原因**：設定頁在 App 啟動時就建好，輸入框用 `useState(meta.xxx)` 拷貝初始值，那時 AsyncStorage 還沒讀完；讀完後輸入框不更新，所以 X-Ingest-Token、助理網址、App 密語看起來是空的（主 Worker 網址因為有預設值才看起來還在）。存檔本身（`POCKET_GUARDIAN_META_V3_2`）沒有被清掉。
- **修法**：`SettingsAndSubsScreen.tsx` 輸入框直接綁 `meta`；助理網址預設 `https://imbroke-assistant.mr-haibaoseal.workers.dev`（以前存過空值也改用預設），重裝後只要填 App 密語。
- **沒做**：剪貼簿匯入設定、Keychain 備份（Feather 重簽換憑證後 Keychain 多半讀不到）。若 Feather 換 Bundle ID 就是另一個 App，存檔會是全新的，這個修法救不了。

---

## 2026-12-11：AI 助理第 1～3 期 — 第 1 期已合併（PR #5），第 2、3 期待審／待部署

- **Worker**：`assistant-worker/`（`imbroke-assistant`，MCP over HTTP，`POST /mcp`；App 端點 `/app/inbox`、`/app/resolve`）。步驟與 Muse 例行工作提示詞在 `assistant-worker/README.md`。
- **工具**：`imbroke_summary`（含 `alerts`：扣款前 2 天／當天、預算 90%、今天超支）、`transactions`、`month_report`、`scold`（`hourly_wage` 由 Muse 讀打工薪水帳傳入）、`reconcile`（唯讀對帳：入帳晚 2～4 天、他行轉帳含手續費）、`propose`／`inbox_status`／`cancel`（待確認收件匣）。
- **安全**：帳本只 SELECT；只寫自己的 `ai_inbox`；兩把獨立密語 `AI_TOKEN`（只 /mcp）與 `APP_TOKEN`（只 /app），都不是 `INGEST_TOKEN`；沒設／太短／兩把相同一律 401。測試會檢查寫入 SQL 只碰 ai_inbox。
- **App 改動（只加不改）**：`core/aiInbox.ts`（待確認 → 本機交易，id＝`aitx-<收件匣 id>` 所以不會重複記帳）、`src/components/AiInboxCard.tsx`（總覽「AI 送來 N 筆待確認」卡，可改金額／品項／分類／時間／帳戶，並提醒前後一天同金額）、設定頁「AI 助理」兩個欄位、`useLedger` 的 `aiInbox／confirmAiItem／rejectAiItem`。`persist` 改成回傳上傳結果；確認時先合併上傳成功才回報「已處理」，失敗時再按一次確認只會重傳不會重複記帳；上次回報失敗的會在下次更新時自動補報。備註標「AI 補記（口頭／對帳）」，記成已鎖定的手動帳。
- **驗證**：`tsc --noEmit` 通過；`vitest run` 通過（含 Worker 測試）。App UI 沒有實機驗證（Windows 無法跑 iOS）。
- **第 3 期對帳解析**：`assistant-worker/src/bankNotice.ts` 解析玉山「每日帳務訊息通知」內文（表格：類別｜通知訊息｜帳號｜日期｜幣別/金額｜備註；轉出／轉入；只有日期）。`imbroke_reconcile` 直接收 `notice_text`。只用假資料測過（19 項 Worker 測試），還沒用真信驗證。讀信由 Muse／Claude 的 Gmail 連接器負責，Worker 不碰信箱也不保存內文。Muse 排程要使用者在 Muse 端設定。
- **使用者要做**：① 合併 PR → 觸發 IPA；② `wrangler deploy`＋兩次 `wrangler secret put`（AI_TOKEN、APP_TOKEN）；③ 連接器加進 Muse 與 claude.ai；④ 新版 IPA 裝好後在設定填助理網址與 APP_TOKEN；⑤ 在 Muse 設定例行工作。

---

## 2026-12-11：每次打包自動遞增版本號（同 PR #3）

- `.github/workflows/build-sidestore-ipa.yml` 新增「Stamp version and build number」步驟：版本＝app.json 的「主.次」＋`github.run_number`（例如 3.3.62），build 號＝run number；同時寫進 app.json（主程式）、小工具 Info.plist、Xcode MARKETING_VERSION／CURRENT_PROJECT_VERSION，以及 `src/buildInfo.ts`（打包時間、commit）。Feather 讀 IPA 版本號，所以每次打包都會跳號。
- 設定頁最下面新增「版本」列，顯示版本、build 號、打包時間與 commit。本機開發顯示 dev。
- 依打包加速標準補上 concurrency、paths-ignore（只改 .md 不打包）、Homebrew env、timeout 45 分鐘。
- **尚未經 CI 驗證**，合併後看 Actions 是否成功、Feather 是否顯示新版本號。

---

## 2026-12-11：漏帳修正 — ✅ PR #2 已合併（a24fff6）、✅ Worker 已部署、IPA 打包中

- **Worker 線上版本**：`2600a816-b3f6-44b6-a35f-272b95862d8d`（2026-12-11 部署；可回滾版本 `45a46823-f749-4382-b357-6e13c145669e`）。
- **D1 帳本已修正**（使用者同意）：銀行 7,851、現金 307，和使用者的實際餘額一致。軟刪除 15 筆（11/1 之後 10 筆銀行校正、3 筆 662 元 Claude、2 筆記在現金的手續費），新增 15 筆（7 筆漏記轉帳／轉入、還原 50 元車費、3 筆 639 元 Claude、2 筆銀行手續費、現金 −20 校正、銀行 −80 小額差異校正）。11/3 的 985 元沒有補記，它就是當天的 ATM 存款 1,000。備份在使用者電腦 `Documents\ImbrokeAF-backup\2026-12-11\`，腳本是 `tools/reconcile/fix-ledger-2026-12-11.mjs`。
- **下一步**：使用者在 Feather 更新新版 IPA，確認銀行顯示 7,851。新版裝好前不要在舊版 App 改帳（舊版會整本覆蓋雲端）。過一兩天再拿銀行餘額對一次，順便確認 iOS 捷徑有轉送「帳戶金額異動」通知。


- **對帳結果**（玉山 11/1–12/9 vs D1）：105 筆對上 71 筆。11/9 的「連加*北 20×2」和「國世銀 1010×2」都是真實交易，App 也都有記到，沒有被去重吃掉。真正漏記的是沒截圖的轉帳／轉入（11/3 +985、11/21 −359 −450、11/23 −1094 +540、11/30 −1215 +2000、12/5 −237）。對照表：`/mnt/project-files/reconcile/對帳結果-2026-11-01_12-09.md`（專案共用資料夾）。
- **根因 1**：玉山「台幣帳戶金額異動～存／提台幣N元」通知的頁尾有「行動銀行驗證碼」廣告字樣，`looksLikeOtp` 把整則當成驗證碼丟掉（收訊紀錄 11/17 300 元那筆可以看到）。
  - 修：`core/parsers.ts` 新增 `parseAccountChange`／`looksLikeAccountChange`，並在驗證碼判斷之前執行。「存」記成轉入；「提」只有在摘要是轉帳類（轉帳／匯款／跨行／非約／約定…）時才記成轉出；刷卡類略過，交給「簽帳金融卡消費」通知記帳，避免重複；ATM／現金類略過。帶交易時間就用銀行時間（absolute）。Worker 遇到這種通知不再交給 AI 重猜。
- **根因 2（風險，這次沒有實際發生）**：同金額轉帳 3 分鐘內一律算重複。
  - 修：`core/dedupe.ts`：兩邊都有銀行時間、而且相差超過 1 秒，就算兩筆不同的轉帳。轉帳配對允許「銀行通知金額＝截圖本金＋手續費（10／15 或截圖上的手續費）」，配對後本金留在轉帳上，差額自動記成一筆銀行手續費（`decision.fee` → `createTransferFee`）。轉入通知會和 30 分鐘內同金額的手動銀行收入合併。
- **根因 3**：App 每次改帳都用 `replace:true` 整本覆蓋 D1，會蓋掉捷徑剛記、App 還沒拉回來的帳。
  - 修：`src/store/useLedger.tsx`：一般修改改成合併上傳。永久刪除、清空回收桶、刪收件匣這三種要讓雲端忘記的操作，會記下 id（`POCKET_GUARDIAN_PURGED_IDS_V1`），先拉雲端合併再整本上傳。「備份到雲端」也會先合併，讀不到雲端時就不備份。只有「帳本歸零」還是直接覆蓋。`mergeLedgerData` 的 `deletedAt` 改成以手機為準，從回收桶還原才傳得到雲端。
- **手續費**：快速記帳時，如果分類或名稱含「手續費」卻選了現金，會自動改記到銀行帳戶。
- **驗證**：`tsc --noEmit` 通過；`vitest run` 76/76 通過（新增 12 項）；esbuild 打包 Worker 成功。尚未實機驗證。
- **使用者要做的事**：① 合併 PR → 觸發 IPA；② 在 `cloudflare-worker/` 執行 `wrangler deploy`（解析修正要部署 Worker 才會對捷徑生效）；③ 確認 iOS 捷徑自動化有涵蓋玉山「帳戶金額異動」通知（不只消費通知）。
- **還沒做（要先經使用者確認，因為會改到帳本資料）**：補記上面漏掉的轉帳、還原 12/8 那筆 50 元、修正 Claude 訂閱的金額（App 記 662，銀行是 639）、把 11/9 兩筆 10 元手續費從現金改到銀行。
- **注意**：`GET /api/state` 不是唯讀（loadLedger 會把整理過的帳本寫回）。要唯讀請用 `wrangler d1 execute pocket-guardian-db --remote --json --command "SELECT data_json FROM ledger_snapshot WHERE id='default'"`。

---

## 2026-12-09：小工具支援 Worker 密語（X-Ingest-Token）— 待 push／CI 驗證

- **背景**：Worker 已設 `INGEST_TOKEN`，沒帶密語一律 401，小工具與其快速記帳因此失效。
- **做法（不用 App Group，因為免費簽名／FlareStore 憑證不保證含 App Group，見 PLAN.md）**：`targets/widget/PocketGuardianWidget.swift` 改用 `AppIntentConfiguration` + `PocketConfigIntent`，使用者長按小工具 → 編輯 → 「密語」欄位貼上；密語存在 widget extension 自己的 `UserDefaults.standard`（`PG_INGEST_TOKEN_V1`），兩個小工具共用，任一個貼過即可。
- `fetchLatest` 與 `QuickWidgetExpenseIntent` 有密語就帶 `X-Ingest-Token`；收到 401 時沿用快取，並在畫面顯示「長按小工具 → 編輯，貼上密語」（旗標 `PG_WIDGET_AUTH_FAILED_V1`，成功一次即清除）。
- **沒動**：App 本體、`targets/app-intents/`（三個捷徑 intent 仍靠網址 `?token=`）、Worker、D1。密語不在任何程式碼或文件裡。
- **同日追加（分支 fix/shortcut-401，待 push／CI）**：`targets/app-intents/PocketGuardianShortcuts.swift` 的三個捷徑 intent（智慧入帳、快速記一筆、查詢安全額度）新增 `ShortcutHTTPGuard`：檢查 HTTP 狀態碼與 `{"ok":false}`。401 顯示「❌ 沒記到：密語錯誤或沒填，請在捷徑網址最後加上 ?token=密語」，其他非 2xx／連線失敗顯示「❌ 沒記到：原因」，不再誤報「已傳送」。其餘行為不變。
- **驗證**：`tsc --noEmit`、`vitest run`（112 通過）已跑；Swift 無法在 Windows 編譯，需看 CI 打包結果。裝好新 IPA 後要先移除舊小工具再重新加入。

---

## ✅ 已部署（2026-11-22，Version `4cffd974`）：線上 Worker 原為舊版，會吃掉「校正餘額往下調」

- **狀態**：使用者已在 Windows 執行 `wrangler deploy` 成功（wrangler 4.166.0）。待使用者在 App「設定 → 備份到雲端」覆蓋 D1 並確認小工具餘額。
- **Windows 部署提示**：先 `$env:PATH = "C:\Program Files\nodejs;$env:APPDATA\npm;$env:PATH"`，再 `npm install -g wrangler@4.166.0 --allow-scripts=esbuild,workerd`，之後在 `cloudflare-worker/` 執行 `wrangler deploy`（npx 會因找不到 node 與 EBUSY 失敗）。

- **根因**：修正 `4c0fdd1`（2026-11-14，`sanitizeLedgerData` 保留負數校正）只在 repo 與 App 裡，**線上 Worker 還沒重新部署**。Worker `loadLedger` 每次讀 D1 都會經過 `new MemoryLedger()` → `sanitizeLedgerData`，舊版會把 `amount < 0` 的校正交易刪掉，且內容有變就直接寫回 D1。
- **影響**：小工具（讀 `/api/widget-summary`）看到的是「少了往下校正」的餘額，所以比 App 高（實例：雲端 $2,407、App $1,598）。T2.19 當時判斷為「上傳失敗」，實際更可能是上傳成功、但被舊 Worker 清掉。T2.20 只解決刷新時機，**解決不了這個問題**。
- **修法**：使用者在 Windows 本機 `cloudflare-worker/` 執行 `npx wrangler deploy`（雲端 session 無法連到 Cloudflare）。部署後在 App「設定 → 備份到雲端」，用 App 本機正確的帳本整份覆蓋 D1，再看小工具。
- 已確認目前 `cloudflare-worker/src/index.ts` 搭配現行 `core/` 可正常打包。

## 0.00 最新變更（2026-11-22，T2.20 雲端寫入成功後立即刷新小工具，尚未推送）

- **問題**：T2.19 修好雲端資料不一致後，小工具仍會停在舊餘額。原因在刷新時機：App 只在離開前景時叫 iOS 刷新小工具（CI 注入的 `PocketWidgetBridge.m`），這時上傳往往還沒完成；小工具 3 秒快取判斷又讓 1.5 秒／3.5 秒的補刷新只讀快取；之後就要等 iOS 自己排程。
- **修改**：新增本地 Expo 模組 `modules/widget-reloader/`（Swift，`WidgetReloader.reloadAll()`，由 autolinking 自動編入，CI 不必改）；`useLedger.tsx` 在 Worker 確認 `ok: true` 後呼叫；小工具快取判斷 3 秒 → 1 秒。Worker、`core/` 未動。
- **驗證**：`tsc --noEmit` 0 errors；`vitest run` 64/64；`expo-modules-autolinking resolve -p apple` 有找到 `WidgetReloader` pod。`expo lint` 因專案無 ESLint 設定且雲端環境無法下載而未執行。**Swift 尚未經 Xcode 編譯**，需推送後由 GitHub Actions 打包確認，再實機驗收。
- **另一個風險（未改）**：小工具請求 `/api/widget-summary` 不帶 token。若日後在 Worker 設定 `INGEST_TOKEN` secret，小工具會一直 401 並永遠顯示快取。

## 0.0 最新變更（2026-11-22，T2.19 雲端上傳失敗自動補傳，v3.3.1）

- **問題**：小工具停在舊餘額、App 偶爾「雲端連線失敗」。查證：Worker `/api/widget-summary` 正常回應，但雲端玉山 $2,407、App 本機 $1,598 → App 的上傳失敗被靜默吞掉，雲端一直是舊的，小工具如實顯示雲端。
- **修改**：只動 `src/store/useLedger.tsx`（見 TASKS T2.19）。Worker、小工具 Swift、`core/` 未動。
- **驗證**：`tsc --noEmit` 0 errors；`vitest run` 64/64。尚未實機驗證。
- **待觀察**：「偶爾連不到雲端」的根因未確認，懷疑 Cloudflare 免費方案 10ms CPU 上限（每次請求都解析整份帳本 JSON）；可到 Cloudflare 後台 Worker → Logs 查是否有 Exceeded CPU。補傳機制讓偶發失敗不再造成資料不一致。

## 0. 最新變更（2026-11-14，T2.17 全站 iOS 原生風格重做，已 commit）

- **新增**：`src/theme/index.ts`（iOS 系統語意色 light/dark、Dynamic Type 字級、`useThemedStyles`）、`src/components/ui/`（`Icon`/`IconTile` SF Symbols 對照表、`List`（Section/Row/Button/LargeTitle/Badge）、`Segmented`、`Field`/`AmountField`/`SearchField`、`FormRow`/`Chip`、`TxRow`、`PushedPage`、`txVisual`（分類圖示色、金額格式、`stripEmoji`））。
- **依賴**：`expo-symbols ~58.0.5`（原生模組 → 必須重新打包 IPA 才會生效；web 預覽以 Material Symbols 字型後備）。
- **App 殼層**：4 分頁（總覽/明細/欠款/設定），iOS 26 浮動膠囊導覽列（保留原生水平分頁滑動與導覽列滑動切換）；捷徑頁改由設定推入；頂部通知改 iOS 通知橫幅（顯示時去除 emoji，`⚠️` 開頭的錯誤 toast 顯示紅色警示圖示，store 內原字串未改動以保留錯誤判斷）。
- **各頁**：總覽（大數字＋進度條＋三格統計、快速記帳 4 格、帳戶、工具、小金庫、最近 5 筆）；明細（搜尋、全部/最近刪除分段、依日期分組、點選展開詳細與操作）；欠款（摘要、+ 開啟表單、依對象/未結清/已結清）；設定（iOS 設定式清單＋推入子頁）。
- **底部字卡**：`ActionSheetModals.tsx` 第 1～446 行的手勢／捲動交接邏輯保留，只調整開關動畫（無縮放／淡出、臨界阻尼彈簧）並重寫畫面為「取消／標題／完成」表單。
- **被拿掉的小東西**：明細列內的「雙源已鎖／前端槽／銀行槽」標籤改為展開後的「來源」文字與鎖頭小圖示；捷徑頁重複的「近期收訊紀錄」移除（設定 → 收訊紀錄仍有）；金額欄旁的「清空」二次確認鈕移除。
- **驗證**：`tsc --noEmit` 0 errors；`vitest run` 112/112 通過；web 預覽 393×852 淺色／深色逐頁目視檢查（總覽、明細展開、欠款、設定、捷徑推入頁、記一筆／ATM／校正餘額字卡）。**尚未在 iPhone 實機驗證**（SF Symbols、BlurView、字卡手勢需實機確認）。
- **本機預覽**：`.claude/launch.json` 新增 `expo-web`（以完整 node 路徑啟動 `expo start --web`），未加入 git。
- **下一步**：使用者確認後 commit → 推送觸發 IPA 打包 → 實機驗收 T2.17。

## 0.1 最新變更（2026-11-14，T2.18 小工具 iOS 原生風格，已 commit）

- `targets/widget/PocketGuardianWidget.swift` 畫面層重寫：系統背景色（淺／深色跟隨系統）、SF Symbols 彩色方塊圖示、系統綠強調、`widgetAccentable` 支援染色模式；鎖定畫面配件用透明背景。資料、快取與兩個 AppIntent 邏輯未改。
- 小工具名稱改為「總餘額」「快速記帳」；「魔術平帳」按鈕改稱「校正」（深連結仍是 `reconcile`）。
- **驗證**：Windows 無法編譯 Swift，**尚未經 Xcode 編譯與實機驗證**；需推送後由 GitHub Actions 打包 IPA 確認編譯通過。
- **下一步**：commit → 推送觸發 IPA → 實機確認小工具（可能需移除舊小工具重新加入）。

## 1. 已完成工作摘要（截至 `v3.3.0+` 黑曜鉑金×冰翡翠配色 ＋ 字卡上下滑動關閉 ＋ 設定全抽屜 ＋ 回收桶一鍵清空）

0. **本次 Session 完成之 4 大更新（2026-10-31 18:52）**：
   - **① 全站 UI 配色升級為「方案 1：🏛️ 黑曜鉑金 × 冰翡翠 (Obsidian Platinum & Jade)」(`App.tsx`, `src/components/LiquidGlassView.tsx`, `src/components/iosAnimations.tsx`, `src/components/MorphingCategoryPill.tsx`, `src/components/SafeConfirmButton.tsx`, `src/components/ActionSheetModals.tsx`, `src/screens/*.tsx`)**：
     - 嚴格保留既有 UI 排版、三層 `LiquidGlassView` 毛玻璃折射與 6 大流體物理動畫（0 破壞）。
     - 採用 **90/10 暗色奢華視覺焦點法則**：90% 空間使用純淨煙燻黑曜毛玻璃（`rgba(13, 18, 22, 0.52)` / `rgba(17, 24, 29, 0.68)`）搭配頂部微米級冷白刀鋒高光（`rgba(255, 255, 255, 0.22)`）與三階冷調灰白字體（主字 `#F8FAFC`、次要字 `#CBD5E1`、輔助字 `rgba(148, 163, 184, 0.72)`）；次要膠囊統一收斂為低調消光冷鈦灰玻璃（`rgba(255, 255, 255, 0.055)`）。
     - **10% 唯一視覺焦點**：僅在「本月剩餘預算光管 (`#059669 → #10B981 → #6EE7B7`)」、「今日可用重點金額 (`#34D399`)」、「主行動按鈕 (`#10B981` 配深黑字 `#04120C`)」與「底部滑動導覽膠囊」點綴低飽和冰翡翠綠，讓重點一眼跳出。
   - **② 記收支 / ATM / 罵醒我 / 魔術平帳底部字卡支援「上下滑動手勢跟手關閉」(`src/components/ActionSheetModals.tsx`)**：
     - 修復先前在 iOS 實機下拉時無動畫且拉動無反應之四大根因：(1) 將原本獨立原生 `<Modal>` 改為與 `DismissibleBanner` 相同根視圖表面的 In-Tree `KeyboardAvoidingView` 頂層覆蓋層（搭配 `renderedActive` 生命週期確保滑出期間內容不提前卸載）；(2) 補齊 `onStartShouldSetPanResponder: () => true`、`onStartShouldSetPanResponderCapture: () => false`、`onPanResponderTerminationRequest: () => false` 及原生 `onTouchStart / onTouchMove / onTouchEnd` 即時跟手位移與瞬時速度計算；(3) 當字卡內容未超過螢幕高度 `68%` 時自動設為 `scrollEnabled={false}`，防止 iOS 原生 `UIScrollView` 發送 `touchesCancelled` 中斷下拉手勢；(4) 移除關閉時的同步 `sheetY = 0` 重置，確保下滑（`dy > 26` 或快速下滑）與上滑（`dy < -28` 或快速上滑）皆有 1:1 跟手動畫、背景遮罩動態明暗漸變與順暢滑出關閉。
   - **③ 「⚙️ 設定」全頁面抽屜化 ＆ 「📡 近期收訊紀錄」展開收合抽屜 (`src/screens/SettingsAndSubsScreen.tsx`, `src/screens/ShortcutsTestBenchScreen.tsx`)**：
     - 設定頁 6 大區塊（`🔄 固定扣款預留`、`🏦 常用轉帳對象字典`、`⚙️ 預算與體感參數`、`📡 近期收訊紀錄`、`☁️ Cloudflare D1 雲端與 SideStore`、`🧹 帳本歸零重置`）與捷徑頁「`📡 近期收訊紀錄`」全部改為預設收合、點擊展開／收起的抽屜卡片。
   - **④ 「☰ 明細 → 7天回收桶」一鍵全部永久刪除、單筆永久刪除 ＆ 「🔄 固定扣款預留」刪除不復活與防當月回溯扣款 (`src/screens/TransactionsScreen.tsx`, `core/memoryLedger.ts`, `src/store/useLedger.tsx`, `cloudflare-worker/src/index.ts`, `core/__tests__/core.test.ts`)**：
     - 在 `MemoryLedger` 與 `useLedger` 新增 `emptyTrash()` 與 `hardDelete(id)`，永久刪除時一併清理對應 `events` 關聯，並以 `{ replace: true }` 同步覆寫 Cloudflare D1 雲端快照，確保刪除後雲端同步不復活、重掃截圖不卡重複。
     - 修復 `mergeLedgerData` 合併邏輯與 `deleteSubscription / deletePayee / deleteDebt / softDeleteTx` 的 `{ replaceCloud: true }` 同步機制：非空白帳本同步時以本機 `subscriptions / payees / debts` 清單為準，並加入 `inFlightPushCountRef` 與 `localMutationSeqRef` 防競態鎖，徹底防止刪除固定扣款預留後被每 8 秒雲端輪詢復活。
     - 修復 `addSubscription` 與 Worker `PUT /api/state`：當新增固定扣款預留的扣款日在當月已過（例如 10/31 新增「每月 5 號扣款」），自動將 `lastChargedMonth` 設為當月（`2026-10`），從下個月 5 號才開始預留與扣款，絕不回溯補扣當月已過日期的餘額。
     - 在「7天回收桶」分頁頂部新增「`🗑️ 一鍵全部刪除 (N)`」防誤觸二次確認工具列，並在每筆回收桶紀錄新增單筆「`永久刪除`」按鈕。

   - **⑤ 全站 5 大分頁「左右滑動切換頁面」與底部流體膠囊即時跟手聯動 (`App.tsx`, `src/components/iosAnimations.tsx`)**：
     - 支援在畫面任意區域或底部懸浮導覽列**往左滑切換下一頁、往右滑切換上一頁**（依序：`◈ 總覽 ↔ ☰ 明細 ↔ 🤝 欠款 ↔ ⚡ 捷徑 ↔ ⚙ 設定`）。
     - 實作智慧方向鎖定（`evaluateSwipeLock`）：當手指垂直滑動（`|dy| > 10`）時立即鎖定為垂直捲動，確保長清單上下滑動 0 誤觸；當水平滑動（`|dx| > 12` 且大於垂直位移 `1.25` 倍）時切入水平跟手模式，支援 1:1 頁面即時位移、首尾頁邊界阻尼回彈（Rubber-banding）、跨過門檻微震動回饋（Haptics）、方向性滑入彈簧動畫，以及底部導覽列冰翡翠選中膠囊隨手指進度即時平滑推進。

0.5. **全站 6 大 iOS 26 頂級流體物理動畫系統（`src/components/iosAnimations.tsx`, `App.tsx`, `src/screens/DashboardScreen.tsx`, `src/screens/TransactionsScreen.tsx`, `src/screens/DebtsScreen.tsx`, `src/components/MorphingCategoryPill.tsx`）**：
   - **方案一（動態島級頂部毛玻璃橫幅）**：`DismissibleBanner` 改為從頂部動態島以 iOS 阻尼彈簧（`damping: 15, stiffness: 230`）伴隨縮放（`0.84 → 1.0`）彈落並觸發輕觸覺震動；手指按住暫停時微幅膨脹（`scale: 1.025`），上滑時即時跟手並加速收合回動態島。
   - **方案二（Apple Wallet 級平滑滾動金額 + 香檳光管刀鋒流光）**：建立 `<AnimatedRollingNumber>` 以 iOS 五次減速曲線平滑滾動金額並帶微幅彈性脈衝；建立 `<LiquidLightTube>` 讓預算光管以 `withSpring` 彈性伸縮並循環掠過香檳金高光折射（Shimmer Sweep）。
   - **方案三（底部流體滑動膠囊導覽列 + 分頁微轉場）**：底部 5 欄導覽列改為共用 `<Animated.View>` 流體滑動琥珀膠囊（Fluid Sliding Pill）平滑滑移至選中分頁，搭配圖示 Q 彈跳動與 `<ScreenTransitionView>` `180ms` 微上浮轉場。
   - **方案四（3D 觸感果凍回彈 `<TactilePressable>`）**：首頁 3 秒極速現金膠囊、2x2 行動矩陣、晚間結算與欠款操作鈕全面支援按壓微縮（`0.92~0.95`）、高光疊加與低阻尼回彈，搭配 `expo-haptics` 觸覺回饋。
   - **方案五（瀑布流進場與自動彈性補位 `<StaggeredItem>`）**：首頁近期明細、明細頁與欠款清單支援依序微延遲瀑布流浮現（`FadeInDown.springify()`）與 `LinearTransition.springify()` 自動補位重排。
   - **方案六（底層大漠鈦金環境光球慢速呼吸律動）**：`AmbientLightCanvas` 左上古銅琥珀與右下大漠金光球以 7.8s / 9.6s 週期於 UI 執行緒慢速呼吸漂移。

1. **全新「🤝 欠款」獨立功能欄與五大進階點子（`core/types.ts`, `core/ledger.ts`, `core/memoryLedger.ts`, `src/store/useLedger.tsx`, `src/screens/DebtsScreen.tsx`, `src/screens/TransactionsScreen.tsx`, `App.tsx`）**：
   - **底部導覽列第 5 分頁「🤝 欠款」**：頂部顯示「🟢 別人欠我」與「🔴 我欠別人」雙生液態玻璃卡、雙向相抵淨額、便當數 🍱 與白打工時數 ⏱️ 換算。
   - **點子 ① 按「人」自動互抵淨額（Auto-Netting）**：在「👤 依對象歸戶」視角下，若同一對象同時有「他欠我」與「我欠他」，自動算出重疊金額並提供「⚡ 一鍵互抵」按鈕對沖銷帳。
   - **點子 ② 聚餐 AA 拆帳計算機 ＋ 明細一鍵轉欠款（保護個人預算）**：支援在欠款頁直接用「🧮 聚餐 AA 拆帳」建立多位朋友代墊，或在「☰ 明細」任一筆消費點選「🤝 轉欠款／AA拆帳」（支援 2/3/4 人平分或全額代墊），代墊部分自動拆分並標記 `isAdvance = true`，真實扣除銀行／現金餘額但**不吃掉個人月預算與每日可用額度**。
   - **點子 ③ BROKE AF 帳齡溫度計（`computeDebtAging`）**：依天數自動標記 `🌱 剛發生`、`⏳ 有點涼了`、`🧊 呆帳警報 (30天+)` 與 `🔥 快還錢！`。
   - **點子 ⑤ 部分還款分期進度條 ＋ 玉山銀行／現金錢包連動**：支援分次收回／歸還（附「先還一半」、「全額」快捷鍵）、視覺化進度條與歷次還款明細，並可選擇同步更新玉山銀行、現金錢包或僅勾銷狀態。
   - **點子 ⑥ 轉帳截圖末 5 碼自動沖銷連動**：當欠款綁定對方帳號末 5 碼（或對應常用轉帳對象 `Payee`），使用 iPhone 轉帳成功頁截圖捷徑入帳時，自動沖銷「我欠別人」欠款並標記 `isAdvance = true` 避免重複扣減個人預算。
2. **標籤錨定轉帳解析器與多格式日期／完整與遮罩帳號解析（`core/parsers.ts`, `core/time.ts`, `core/dedupe.ts`, `core/memoryLedger.ts`）**：
   - `parseTransferPage` 改為標籤錨定結構（同時支援單欄逐行與 iOS Vision 雙欄分開讀排版），精準取得 `轉帳金額`（支援 `20`、`100`、`274`、`1,000`），排除狀態列 `10:50` / 電量 `100`、手續費 `0`/`15`、三碼銀行通用結構 `^\d{3}[ \t]*[\u4e00-\u9fa5A-Za-z]{2,}` 與日期。
   - `taipeiLocalToIso` 擴充支援西元年（`2026-10-28`、`2026/10/28`）、民國年（`115/10/28`、`115年10月28日` 自動 `+1911`）與短日期時間（`10/26 02:07`）。
   - 已依使用者需求**徹底移除「轉入自己帳戶（內部移轉，不計入支出）」(`isSelfTransfer` / `internal_transfer`) 忽略機制**；同時支援在同一畫面並存「未遮罩完整對方帳號（如 `0222979124126` → `24126`）」與「遮罩自己帳號（如 `********83151`）」時精準擷取對方帳號末 5 碼 `24126` 與對方姓名 `潘O杏`，並於 `sanitizeLedgerData` 自動補記曾被誤標為 `轉入自己帳戶` 的轉帳事件。
   - 補強無時間戳截圖與跨通道轉帳在 `±3 分鐘` 內的重複觸發攔截（`duplicate`）。
2. **結構化白名單 `parseWallet`、外幣攔截與無誤殺行銷過濾（`core/parsers.ts`）**：
   - 移除 `parseWallet` 寬鬆的 `N 元` 自由文字匹配；新增外幣偵測（`US$10.00`、`¥1,000` 等），偵測到外幣或缺金額時一律標為 `unknown` 送入收件匣待確認，絕不誤當新台幣或 `$0` 入帳。
   - 將行銷攔截改為促銷條件結構 `PROMO_CAMPAIGN_RE`，確保「雙11 刷卡滿 1,000 元送 100 元刷卡金，立即登錄」在所有通道皆略過且不 fallback 至 `wallet`，而「消費 NT$320，享 1% 回饋」正常入帳 `$320`。
   - 全面移除 `core/parsers.ts` 內的 Regex Lookbehind `(?<!...)`，並加上最外層 `try / catch` 防崩潰保護，確保 Hermes 與 Cloudflare V8 100% 相容。
3. **「📥 未入帳／已略過收件匣」與 iOS 27「錢包 (Wallet)」＋ AI 提示詞雙模式設定指南（`src/screens/ShortcutsTestBenchScreen.tsx`, `src/store/useLedger.tsx`, `core/memoryLedger.ts`, `targets/app-intents/PocketGuardianShortcuts.swift`）**：
   - `MemoryLedger` 儲存事件時自動將 9～16 碼完整銀行帳號遮罩為 `****末5碼`，並自動清理超過 30 天的舊事件。
   - 在「⚡ 捷徑」分頁新增「📥 未入帳／已略過收件匣」，支援一鍵「✍️ 手動補記」與「🗑️ 刪除」。
   - 針對 iOS 27 捷徑大改版（原「交易」改名為「錢包 (Wallet)」，並支援 AI 提示詞自動產生模塊），同步更新 App 內設定指南與 Swift `IngestNotificationIntent` 參數描述。
4. **頂部單一毛玻璃橫幅觸控與計時優化（`App.tsx`, `src/store/useLedger.tsx`）**：
   - 以遞增 `toastSeq` 確保連續相同通知必重置倒數；一般通知 4.5 秒消失、`⚠️ 未入帳` 錯誤通知延長為 8 秒消失；手指按住橫幅時暫停倒數；移除左右滑動（避免與 iOS 左緣返回手勢衝突），僅保留往上滑動與 `✕` 關閉。

---

## 2. 最新測試與環境狀態

- **Windows 環境注意事項**：本機 Node.js 位於 `C:\Program Files\nodejs`，若在終端機執行 `npx` / `vitest` / `wrangler` 遇到找不到 `node`，請先確保 `$env:PATH = "C:\Program Files\nodejs;$env:PATH"`。
- **TypeScript 型別檢查 (`npx tsc --noEmit`)**：✅ **通過（0 Errors）**
- **Vitest 單元測試 (`npx vitest run`)**：✅ **通過（1 Test File, 62/62 Tests Passed）**
  - 涵蓋實機 7724/7794 轉出截圖、7717 玉山存摺明細轉入收入（`網路非約轉帳 ... 轉帳給此帳號` -> `轉入：阮*豫 ****88173 +$500`，排除年份 `2026` 與 `帳戶餘額 2,040`）、7793 錯誤截圖精簡提示、刪除舊交易後重掃不吃單（`mergeLedgerData` 忽略已刪除交易的 `idempotencyKey`）、7天回收桶一鍵全部永久刪除 (`emptyTrash`) 與單筆永久刪除 (`hardDelete`)、以及 Cloudflare Workers AI / iOS 捷徑 AI 結構化 JSON 解析。

---

## 3. 下一步行動（供接手的 Cline Agent 參考）

1. **禁止全倉掃描與禁止重寫已完成模組**：
   - 請先閱讀 `AGENTS.md`、`HANDOFF.md`、`TASKS.md`，並檢查 `git status`。
   - 只讀取與使用者當前指令直接相關的 1～3 個檔案，嚴禁掃描 `node_modules`、`.expo`、`dist-ipa`。
2. **等待使用者實機測試 `v3.2.3` 回饋**：
   - 若使用者回報特定銀行通知或轉帳截圖文字格式需微調：只讀取並修改 `core/parsers.ts` 與 `core/__tests__/core.test.ts`，跑過 `npx vitest run` 後，可在獲得使用者同意後於 `cloudflare-worker/` 執行 `npx wrangler deploy` 即時更新雲端解析器（0 元免費，免重裝 App）。
   - 若使用者要求調整 UI 細節：只修改對應的 `src/screens/*.tsx` 或 `App.tsx`，確認 `npx tsc --noEmit` 通過。
   - **重要成本護欄**：未經使用者明確指示「打包 IPA / 推送 GitHub」，切勿主動執行 `git push` 或 `gh workflow run` 以免消耗 GitHub Actions macOS 分鐘數。
